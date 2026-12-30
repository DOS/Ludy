// SPDX-License-Identifier: AGPL-3.0-only
// Record a meeting in the app (AI Meeting Notes M7, #2581). The microphone, and the camera when "Ghi cả video" is ticked.
// Consent comes first: nothing is captured before the notice is confirmed and the meeting (which stores that confirmation)
// exists. The recording is written to this device as it goes (IndexedDB), so a reload or a closed tab loses at most the
// last few seconds, and it is uploaded when stopped through the same media route as a file upload. Since #3197 the recorder
// itself is the app-level controller (lib/recording-controller.ts): this screen is its form and its view, so moving to
// another screen does not stop the recording. Vy has no part on this screen: the recorder, the timer and the upload work with AI off.
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MEETING_SUMMARY_TEMPLATES, NOTES_BODY_MAX, WRITTEN_CONSENT_METHODS, type LiveConsentMethod, type MeetingLanguage, type BuiltInSummaryTemplate, type MeetingVisibility } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { ContactMeetingFacts } from '../components/contact-meeting-facts.tsx';
import { useMe } from '../components/conversation-inbox.tsx';
import { useConsentPolicy } from '../components/consent-policy.tsx';
import { MeetingBrief } from '../components/meeting-brief.tsx';
import {
  MeetingContextPickers,
  meetingContextPayload,
  normalizePrefillId,
  useMeetingContextData,
  type MeetingContextValue,
} from '../components/meeting-context-pickers.tsx';
import { ImportAutoClaim } from '../components/meeting-import-claim.tsx';
import { MeetingLive } from '../components/meeting-live.tsx';
import { MeetingLiveAsk } from '../components/meeting-live-ask.tsx';
import { MeetingLiveMarkersBar } from '../components/meeting-live-markers.tsx';
import {
  MeetingLiveAutoSaveStatus,
  MeetingLiveHandoffFooter,
  MeetingLiveNotesToolbar,
  MeetingLiveParallelNotesHeader,
  useLiveTemplatePlaybookSync,
  type LiveTemplatePlaybookSyncController,
} from '../components/meeting-live-parallel-notes.tsx';
import {
  MeetingLiveAudioWatchdog,
  MeetingPreRecordAudioCheck,
  RecoverableRecordingSummary,
} from '../components/meeting-recording-health.tsx';
import {
  MeetingRecordPlaybookChecklist,
  MeetingRecordPlaybookPicker,
} from '../components/meeting-playbook-studio.tsx';
import { editNotes, hasErrorCode, notesSaveInput, withinNotesLimit, type NotesDraft } from '../components/meeting-notes.tsx';
import { MeetingSeries } from '../components/meeting-series.tsx';
import { MeetingMediaDropzone } from '../components/meeting-media-dropzone.tsx';
import { RecordingNotice } from '../components/recording-notice.tsx';
import { ErrorText, PageCanvas, PageHeader } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient, uploadMeetingMedia } from '../lib/api.ts';
import { isMediaAlreadyRecorded, isMeetingUploadAborted, type MeetingMediaValidationError, type MeetingUploadProgress } from '../lib/meeting-upload.ts';
import { formatTime } from '../lib/format.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  appendLineToNotesBody,
  mergeDeferredMarkerLines,
  notifyLiveMarkerNotesCleared,
  registerLiveScratchpadCoordinator,
  sanitizeLiveNoteBody,
} from '../lib/meeting-live-markers.ts';
import {
  formatQuickMeetingTitle,
  MAX_UPCOMING_QUICK_PICK,
  QUICK_TITLE_MAX_CHARS,
  resolveQuickTitleLocale,
  selectUpcomingQuickPickEvents,
  type QuickPickAgendaEvent,
  type QuickTitleLocale,
} from '../lib/meeting-quick-title.ts';
import {
  MEETING_LIVE_MARKER_APPENDED_EVENT,
  applyLiveMarkerAppendedEvent,
  applyQuickNoteFormat,
  clearLiveRecordingTemplateState,
  getLiveParallelNotesCopy,
  getLiveRecordingTemplateState,
  mergeTemplateHeadings,
  parseLiveMarkerAppendedDetail,
  resolveAutoSaveStatus,
  resolveLiveParallelNotesLocale,
  setLiveRecordingTemplateState,
  type MeetingLiveMarkerAppendedDetail,
  type QuickFormatAction,
} from '../lib/meeting-live-parallel-notes.ts';
import {
  SCRATCHPAD_QUICK_TAGS,
  countCodePoints,
  extractScratchpadBookmarks,
  formatRecordUpcomingCountdown,
  getRecordingStartBlocker,
  insertScratchpadQuickTag,
  isConsentMethodNotAllowed,
  sanitizeRecordingTitle,
  sanitizeScratchpadForCopy,
  type ScratchpadQuickTag,
} from '../lib/meeting-record-workbench.ts';
import {
  clearLiveRecordingPlaybookState,
  getLiveRecordingPlaybookState,
  setLiveRecordingPlaybookState,
  type MeetingPlaybook,
} from '../lib/meeting-playbooks.ts';
import {
  RECORDING_HEALTH_COPY,
  readActiveRecordingAudioStream,
  resolveRecordingHealthLocale,
  subscribeActiveRecordingAudioStream,
} from '../lib/meeting-recording-health.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';
import {
  appendCarryoverBlockToNotes,
  clearPendingCarryoverAgenda,
  getCarryoverPrepCopy,
  readPendingCarryoverAgenda,
  registerCarryoverNotesInserter,
  resolveCarryoverPrepLocale,
  type CarryoverNotesInsertResult,
  type PendingCarryoverAgenda,
} from '../lib/meeting-carryover-prep.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { createIndexedDbChunkStore, formatClock, RECORDING_NOTICE, startBlocker, type ChunkStore, type RecordingMeta } from '@ludy/meeting-recorder';
import {
  clearRecorderError,
  getRecorderSnapshot,
  isOwnRecording,
  pauseOrResume,
  recorderElapsedMs,
  startRecording,
  stop,
  subscribeRecorder,
  uploadRecording,
} from '../lib/recording-controller.ts';

// A recording whose meta was touched this recently is still being written, by another tab.
const LIVE_WITHIN_MS = 15_000;
const SCRATCHPAD_DEBOUNCE_MS = 1_200;
const COPY_RESET_MS = 2_000;
const COUNTDOWN_TICK_MS = 30_000;
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

export interface TimestampInsertResult {
  text: string;
  cursor: number;
  exceeded: boolean;
}

/** Formats recording elapsed milliseconds as `[mm:ss]` (or `[h:mm:ss]` after an hour). */
export function formatElapsedTimestamp(elapsedMs: number): string {
  return `[${formatClock(elapsedMs)}]`;
}

/** Inserts a timestamp token plus trailing space at the textarea cursor/selection while honoring `NOTES_BODY_MAX`. */
export function insertTimestampAtCursor(
  text: string,
  timestamp: string,
  selectionStart?: number | null,
  selectionEnd?: number | null,
  maxCodePoints: number = NOTES_BODY_MAX,
): TimestampInsertResult {
  const rawStart = selectionStart ?? text.length;
  const rawEnd = selectionEnd ?? rawStart;
  const start = Math.max(0, Math.min(rawStart, text.length));
  const end = Math.max(0, Math.min(rawEnd, text.length));
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  const before = text.slice(0, from);
  const after = text.slice(to);
  const prefix = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const insertion = `${prefix}${timestamp} `;
  const next = `${before}${insertion}${after}`;
  if (Array.from(next).length > maxCodePoints) {
    return { text, cursor: from, exceeded: true };
  }
  return { text: next, cursor: before.length + insertion.length, exceeded: false };
}

type RecordPrefill = { title?: string; projectId?: string; partyId?: string; dealId?: string; calendarEventId?: string; agendaId?: string };

// Binds the agendaId that belongs to an actively recording meeting so navigating to /record?agendaId=B
// while meeting A is recording never offers meeting B's staged carryover agenda inside meeting A.
const recordingAgendaByMeetingId = new Map<string, string | null>();

function safeEventTime(iso: string, locale: QuickTitleLocale): string {
  if (!iso || Number.isNaN(Date.parse(iso))) return '';
  return formatTime(iso, locale);
}

function RecordPrepContext({
  slug,
  meetingId,
  prefill,
}: {
  slug: string;
  meetingId: string;
  prefill: RecordPrefill;
}) {
  const t = useTranslations('meetings');
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const hasPrefill = Boolean(prefill.agendaId || prefill.partyId || prefill.dealId || prefill.projectId || prefill.calendarEventId);
  const seriesQuery = useQuery({
    ...orpc.meetings.series.openItems.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
    enabled: !hasPrefill,
  });
  const hasSeries = Boolean(seriesQuery.data?.previous);
  if (!hasPrefill && !hasSeries) return null;

  return (
    <Card data-testid="record-prep-context">
      <CardHeader className="py-3">
        <Button
          type="button"
          variant="ghost"
          className="min-h-11 w-full justify-between px-2 text-left font-medium"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((v) => !v)}
          data-testid="record-prep-toggle"
        >
          <span>{t('record.scratchpad.prepTitle')}</span>
          <span className="text-xs text-muted-foreground">
            {open ? t('record.scratchpad.prepHide') : t('record.scratchpad.prepShow')}
          </span>
        </Button>
      </CardHeader>
      {open && (
        <CardContent id={panelId} className="space-y-4 pt-0">
          {prefill.agendaId ? (
            <>
              <MeetingBrief slug={slug} agendaId={prefill.agendaId} linkedMeetingId={meetingId} isRecorder />
              <ContactMeetingFacts slug={slug} targetKind="agenda" targetId={prefill.agendaId} linkedMeetingId={meetingId} isRecorder />
            </>
          ) : (
            <>
              <MeetingBrief slug={slug} meetingId={meetingId} isRecorder />
              {(prefill.partyId || prefill.dealId || prefill.calendarEventId) && (
                <ContactMeetingFacts slug={slug} targetKind="meeting" targetId={meetingId} linkedMeetingId={meetingId} isRecorder />
              )}
            </>
          )}
          <MeetingSeries meetingId={meetingId} isRecorder startedAt={null} />
        </CardContent>
      )}
    </Card>
  );
}

function LiveScratchpad({
  slug,
  userId,
  agendaId,
  nowMs,
  meetingId,
  elapsedMs,
  summaryTemplate,
  selectedPlaybookId,
  isServerCustomTemplate,
  customTemplateName,
  customTemplateHeadings,
  templateSync,
  flushRef,
}: {
  slug: string;
  userId: string | null;
  agendaId?: string | undefined;
  nowMs?: number | undefined;
  meetingId: string;
  elapsedMs: number;
  summaryTemplate: BuiltInSummaryTemplate;
  selectedPlaybookId: string;
  isServerCustomTemplate: boolean;
  customTemplateName: string | null;
  customTemplateHeadings: readonly string[];
  templateSync: LiveTemplatePlaybookSyncController;
  flushRef: MutableRefObject<(() => Promise<boolean>) | null>;
}) {
  const t = useTranslations('meetings');
  const rawLocale = useLocale();
  const locale = resolveQuickTitleLocale(rawLocale);
  const parallelCopy = getLiveParallelNotesCopy(resolveLiveParallelNotesLocale(rawLocale));
  const carryoverCopy = getCarryoverPrepCopy(resolveCarryoverPrepLocale(rawLocale));
  const capacityId = useId();
  const notes = useQuery({
    ...orpc.meetings.results.notesGet.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
  });
  const [draft, setDraft] = useState<NotesDraft | null>(null);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [insertAnnouncement, setInsertAnnouncement] = useState<{ readonly kind: 'status' | 'error'; readonly text: string } | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [lastLocalSavedAt, setLastLocalSavedAt] = useState<string | null>(null);
  const [flushing, setFlushing] = useState(false);
  const [flushError, setFlushError] = useState<unknown>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [flushTick, setFlushTick] = useState(0);
  const [pendingCarryover, setPendingCarryover] = useState<PendingCarryoverAgenda | null>(() =>
    readPendingCarryoverAgenda({ orgSlug: slug, userId, agendaId, nowMs }),
  );
  const [insertingCarryover, setInsertingCarryover] = useState(false);
  const insertingCarryoverRef = useRef(false);
  const carryoverSeqRef = useRef(0);
  const areaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);
  const pendingCursorRef = useRef<number | null>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const deferredMarkerLinesRef = useRef<string[]>([]);
  const deferredBasedOnRef = useRef<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyMountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The autosave in flight and the body it sends, so the Stop flush does not send the same body a second time
  // and can deterministically drain queued 4H-1 markers against the settled timestamp without microtask races.
  type SettledSaveSnapshot = {
    readonly saveId: number;
    readonly rawText: string;
    readonly bodyToSave: string;
    readonly saved: boolean;
    readonly updatedAt: string | null;
  };
  const inFlightPromiseRef = useRef<{ body: string; promise: Promise<SettledSaveSnapshot | null> } | null>(null);
  const saveSeqRef = useRef(0);
  const appliedSaveIdRef = useRef(0);
  const mountedRef = useRef(true);
  const queuedSaveRef = useRef(false);
  const markerAppendInFlightRef = useRef(false);
  const markerAppendIdleRef = useRef<{ promise: Promise<void>; resolve: () => void } | null>(null);
  const markerSeqRef = useRef(0);
  const pendingMarkersRef = useRef<MeetingLiveMarkerAppendedDetail[]>([]);
  const notesDataRef = useRef(notes.data);
  notesDataRef.current = notes.data;

  useEffect(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
    setFlushError(null);
    setLastLocalSavedAt(null);
    setInsertAnnouncement(null);
    pendingMarkersRef.current = [];
    deferredMarkerLinesRef.current = [];
    deferredBasedOnRef.current = null;
    appliedSaveIdRef.current = saveSeqRef.current;
  }, [meetingId]);

  useEffect(() => {
    carryoverSeqRef.current += 1;
    insertingCarryoverRef.current = false;
    setInsertingCarryover(false);
    setPendingCarryover(readPendingCarryoverAgenda({ orgSlug: slug, userId, agendaId, nowMs }));
  }, [slug, userId, agendaId, meetingId, nowMs]);

  const prevStructureKeyRef = useRef(`${summaryTemplate}:${selectedPlaybookId}`);
  useEffect(() => {
    const nextKey = `${summaryTemplate}:${selectedPlaybookId}`;
    if (prevStructureKeyRef.current !== nextKey) {
      prevStructureKeyRef.current = nextKey;
      setInsertAnnouncement(null);
    }
  }, [summaryTemplate, selectedPlaybookId]);

  useEffect(() => {
    copyMountedRef.current = true;
    mountedRef.current = true;
    return () => {
      copyMountedRef.current = false;
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const saved = notes.data?.body ?? '';
  const text = draft?.text ?? saved;
  const dirty = draft !== null && draft.text.trim() !== saved.trim();

  const savedRef = useRef<{ body: string; updatedAt: string | null }>({
    body: saved,
    updatedAt: notes.data?.updatedAt ?? null,
  });
  const supersededSavedStampRef = useRef<string | null | undefined>(undefined);
  const prevNotesSyncRef = useRef<{ meetingId: string; data: typeof notes.data }>({
    meetingId,
    data: notes.data,
  });
  const draftRef = useRef<NotesDraft | null>(draft);
  const prevDraftSyncRef = useRef<NotesDraft | null>(draft);
  if (prevNotesSyncRef.current.meetingId !== meetingId) {
    prevNotesSyncRef.current = { meetingId, data: notes.data };
    supersededSavedStampRef.current = undefined;
    savedRef.current = { body: saved, updatedAt: notes.data?.updatedAt ?? null };
    prevDraftSyncRef.current = draft;
    draftRef.current = draft;
  } else {
    if (draft !== prevDraftSyncRef.current) {
      prevDraftSyncRef.current = draft;
      draftRef.current = draft;
    }
    if (notes.data !== prevNotesSyncRef.current.data) {
      prevNotesSyncRef.current = { meetingId, data: notes.data };
      const incomingUpdatedAt = notes.data?.updatedAt ?? null;
      if (supersededSavedStampRef.current === undefined || incomingUpdatedAt !== supersededSavedStampRef.current) {
        savedRef.current = { body: saved, updatedAt: incomingUpdatedAt };
        supersededSavedStampRef.current = undefined;
      }
    }
  }

  const applyQueuedMarkers = (
    markers: readonly MeetingLiveMarkerAppendedDetail[],
    settled?: { readonly rawText: string; readonly bodyToSave: string; readonly saved: boolean; readonly updatedAt: string | null },
  ): { readonly text: string; readonly basedOn: string | null; readonly dirty: boolean; readonly serverUpdatedAt: string | null } => {
    const notesQueryKey = orpc.meetings.results.notesGet.queryKey({ input: { meetingId } });
    const computePostSaveDraft = (current: NotesDraft | null): NotesDraft | null => {
      if (!settled) return current;
      if (current === null) return null;
      if (current.text !== settled.rawText || current.text !== settled.bodyToSave) {
        return { text: current.text, basedOn: settled.updatedAt };
      }
      return null;
    };

    const cached = queryClient.getQueryData<{ meetingId: string; body: string; updatedAt: string | null }>(notesQueryKey);
    const hasServerBase = settled !== undefined || cached !== undefined || notesDataRef.current !== undefined;
    let serverBody = settled
      ? (settled.saved ? sanitizeLiveNoteBody(settled.bodyToSave) : '')
      : (cached?.body ?? notesDataRef.current?.body ?? '');
    let serverUpdatedAt = settled ? settled.updatedAt : (cached?.updatedAt ?? notesDataRef.current?.updatedAt ?? null);

    if (settled && !settled.saved && settled.updatedAt === null) {
      notifyLiveMarkerNotesCleared(meetingId);
    }

    if (markers.length === 0) {
      if (settled) {
        const cleanServerBody = sanitizeLiveNoteBody(serverBody);
        savedRef.current = { body: cleanServerBody, updatedAt: serverUpdatedAt };
        supersededSavedStampRef.current = undefined;
        if (!composingRef.current) {
          deferredMarkerLinesRef.current = [];
          deferredBasedOnRef.current = null;
        } else {
          deferredBasedOnRef.current = serverUpdatedAt;
        }
        queryClient.setQueryData(notesQueryKey, {
          meetingId,
          body: cleanServerBody,
          updatedAt: serverUpdatedAt,
        });
        const nextDraft = computePostSaveDraft(draftRef.current);
        draftRef.current = nextDraft;
        if (mountedRef.current) {
          if (!composingRef.current) {
            setDraft(computePostSaveDraft);
          }
          setLastLocalSavedAt(serverUpdatedAt);
        }
        const effText = composingRef.current
          ? mergeDeferredMarkerLines(nextDraft?.text ?? cleanServerBody, deferredMarkerLinesRef.current)
          : (nextDraft?.text ?? cleanServerBody);
        const effBasedOn = composingRef.current
          ? (deferredBasedOnRef.current ?? (nextDraft ? nextDraft.basedOn : serverUpdatedAt))
          : (nextDraft ? nextDraft.basedOn : serverUpdatedAt);
        const effDirty = nextDraft !== null && effText.trim() !== cleanServerBody.trim();
        latestRef.current = {
          ...latestRef.current,
          text: effText,
          basedOn: effBasedOn,
          dirty: effDirty,
          savedBody: cleanServerBody,
        };
        return { text: effText, basedOn: effBasedOn, dirty: effDirty, serverUpdatedAt };
      }
      const curDraft = draftRef.current;
      const effText = curDraft?.text ?? serverBody;
      const effBasedOn = curDraft ? curDraft.basedOn : serverUpdatedAt;
      return {
        text: effText,
        basedOn: effBasedOn,
        dirty: curDraft !== null && curDraft.text.trim() !== serverBody.trim(),
        serverUpdatedAt,
      };
    }

    markerSeqRef.current += markers.length;
    let needsInvalidate = !hasServerBase;
    let latestServerStamp = serverUpdatedAt;

    for (const detail of markers) {
      if (!hasServerBase) {
        if (detail.updatedAt !== null) latestServerStamp = detail.updatedAt;
        needsInvalidate = true;
        continue;
      }
      const serverMerged = applyLiveMarkerAppendedEvent({
        currentText: serverBody,
        currentBasedOn: serverUpdatedAt,
        detail,
        maxCodePoints: NOTES_BODY_MAX,
      });
      if (serverMerged.staleConflict) {
        needsInvalidate = true;
      } else if (!serverMerged.exceeded) {
        serverBody = serverMerged.text;
        serverUpdatedAt = serverMerged.basedOn;
        if (serverMerged.basedOn !== null) latestServerStamp = serverMerged.basedOn;
      }
    }

    if (hasServerBase) {
      const cleanServerBody = sanitizeLiveNoteBody(serverBody);
      if (settled) {
        supersededSavedStampRef.current = undefined;
      } else if (serverUpdatedAt !== savedRef.current.updatedAt) {
        supersededSavedStampRef.current = savedRef.current.updatedAt;
      }
      savedRef.current = { body: cleanServerBody, updatedAt: serverUpdatedAt };
      queryClient.setQueryData(notesQueryKey, {
        meetingId,
        body: cleanServerBody,
        updatedAt: serverUpdatedAt,
      });
    }
    if (latestServerStamp !== null && mountedRef.current) {
      setLastLocalSavedAt(latestServerStamp);
    }

    let computedDraft = computePostSaveDraft(draftRef.current);
    if (computedDraft !== null) {
      for (const detail of markers) {
        const preview = applyLiveMarkerAppendedEvent({
          currentText: computedDraft.text,
          currentBasedOn: computedDraft.basedOn,
          detail,
          maxCodePoints: NOTES_BODY_MAX,
        });
        if (preview.staleConflict) {
          needsInvalidate = true;
        } else if (preview.exceeded) {
          if (mountedRef.current) {
            setLimitError(t('record.scratchpad.limitReached', { max: String(NOTES_BODY_MAX) }));
          }
        } else {
          computedDraft = { text: preview.text, basedOn: preview.basedOn };
        }
      }
    }
    draftRef.current = computedDraft;

    if (mountedRef.current) {
      setDraft((currentDraft) => {
        let nextDraft = computePostSaveDraft(currentDraft);
        if (nextDraft === null) return null;
        for (const detail of markers) {
          const merged = applyLiveMarkerAppendedEvent({
            currentText: nextDraft.text,
            currentBasedOn: nextDraft.basedOn,
            detail,
            maxCodePoints: NOTES_BODY_MAX,
          });
          if (!merged.exceeded && !merged.staleConflict) {
            nextDraft = { text: merged.text, basedOn: merged.basedOn };
          }
        }
        return nextDraft;
      });
    }

    if (needsInvalidate) {
      void queryClient.invalidateQueries({ queryKey: notesQueryKey });
    }
    const effText = computedDraft?.text ?? serverBody;
    const effBasedOn = computedDraft ? computedDraft.basedOn : serverUpdatedAt;
    const effDirty = computedDraft !== null && computedDraft.text.trim() !== serverBody.trim();
    latestRef.current = {
      ...latestRef.current,
      text: effText,
      basedOn: effBasedOn,
      dirty: effDirty,
      savedBody: sanitizeLiveNoteBody(serverBody),
    };
    return {
      text: effText,
      basedOn: effBasedOn,
      dirty: effDirty,
      serverUpdatedAt,
    };
  };
  const applyQueuedMarkersRef = useRef(applyQueuedMarkers);
  applyQueuedMarkersRef.current = applyQueuedMarkers;

  const applySettledSaveAndMarkers = (settled: SettledSaveSnapshot) => {
    if (appliedSaveIdRef.current >= settled.saveId) {
      const extra = pendingMarkersRef.current.splice(0);
      return applyQueuedMarkersRef.current(extra);
    }
    appliedSaveIdRef.current = settled.saveId;
    const queued = pendingMarkersRef.current.splice(0);
    return applyQueuedMarkersRef.current(queued, {
      rawText: settled.rawText,
      bodyToSave: settled.bodyToSave,
      saved: settled.saved,
      updatedAt: settled.updatedAt,
    });
  };
  const applySettledSaveAndMarkersRef = useRef(applySettledSaveAndMarkers);
  applySettledSaveAndMarkersRef.current = applySettledSaveAndMarkers;

  const save = useMutation({
    mutationFn: async (payload: { saveId: number; rawText: string; body: string; basedOn: string | null }) => {
      const req = orpc.meetings.results.notesSave.call({ meetingId, body: payload.body, basedOn: payload.basedOn });
      let entry: { body: string; promise: Promise<SettledSaveSnapshot | null> } | null = null;
      const clearEntry = () => {
        if (entry !== null && inFlightPromiseRef.current === entry) inFlightPromiseRef.current = null;
      };
      const tracked = req.then(
        (done) => {
          clearEntry();
          return {
            saveId: payload.saveId,
            rawText: payload.rawText,
            bodyToSave: payload.body,
            saved: done.saved,
            updatedAt: done.updatedAt,
          };
        },
        () => {
          clearEntry();
          return null;
        },
      );
      entry = { body: payload.body, promise: tracked };
      inFlightPromiseRef.current = entry;
      try {
        return await req;
      } finally {
        clearEntry();
      }
    },
    onSuccess: (done, payload) => {
      applySettledSaveAndMarkersRef.current({
        saveId: payload.saveId,
        rawText: payload.rawText,
        bodyToSave: payload.body,
        saved: done.saved,
        updatedAt: done.updatedAt,
      });
      setFlushError(null);
      setSavedNotice(true);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key() });
    },
    onError: () => {
      const queued = pendingMarkersRef.current.splice(0);
      if (queued.length > 0) {
        applyQueuedMarkersRef.current(queued);
      }
    },
  });

  const saveResetRef = useRef(save.reset);
  saveResetRef.current = save.reset;
  const activeSaveError = flushError ?? save.error ?? null;
  const stale = hasErrorCode(activeSaveError, 'NOTES_STALE');
  const notesReady = !notes.isPending && !notes.error && notes.data !== undefined;
  const effectiveDraft = draftRef.current;
  const effectiveText = composingRef.current
    ? mergeDeferredMarkerLines(effectiveDraft?.text ?? savedRef.current.body, deferredMarkerLinesRef.current)
    : (effectiveDraft?.text ?? savedRef.current.body);
  const effectiveBasedOn = composingRef.current
    ? (deferredBasedOnRef.current ?? (effectiveDraft ? effectiveDraft.basedOn : savedRef.current.updatedAt))
    : (effectiveDraft ? effectiveDraft.basedOn : savedRef.current.updatedAt);
  const effectiveDirty = effectiveDraft !== null && effectiveText.trim() !== savedRef.current.body.trim();
  const latestRef = useRef({
    text: effectiveText,
    basedOn: effectiveBasedOn,
    dirty: effectiveDirty,
    stale,
    saveError: activeSaveError,
    isPending: save.isPending,
    notesReady,
    savedBody: savedRef.current.body,
  });
  latestRef.current = {
    text: effectiveText,
    basedOn: effectiveBasedOn,
    dirty: effectiveDirty,
    stale,
    saveError: activeSaveError,
    isPending: save.isPending,
    notesReady,
    savedBody: savedRef.current.body,
  };

  const clearDebounce = () => {
    if (debounceRef.current !== null) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
  };

  const triggerSave = () => {
    clearDebounce();
    const cur = latestRef.current;
    if (!cur.dirty || cur.stale) return;
    if (composingRef.current || markerAppendInFlightRef.current || inFlightPromiseRef.current !== null || cur.isPending) {
      queuedSaveRef.current = true;
      return;
    }
    queuedSaveRef.current = false;
    setFlushError(null);
    const saveId = ++saveSeqRef.current;
    save.mutate(
      { saveId, rawText: cur.text, body: cur.text.trim(), basedOn: cur.basedOn },
      {
        onSettled: () => {
          if (queuedSaveRef.current) {
            queuedSaveRef.current = false;
            setFlushTick((n) => n + 1);
          }
        },
        onError: () => {
          queuedSaveRef.current = false;
        },
      },
    );
  };

  useEffect(() => {
    if (flushTick > 0) triggerSave();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flushTick]);

  // Debounced auto-save while typing so notes stay persisted without blocking capture.
  useEffect(() => {
    if (!dirty || stale) return;
    clearDebounce();
    debounceRef.current = setTimeout(() => {
      triggerSave();
    }, SCRATCHPAD_DEBOUNCE_MS);
    return clearDebounce;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, dirty, stale]);

  // Expose an awaitable serialized flush called before Live Ask Vy, before live moment marker appends (#12745),
  // and on Stop/unmount. Shares `inFlightPromiseRef` with autosave so two `notesSave` calls never overlap or trigger false NOTES_STALE.
  useEffect(() => {
    const flushInternal = async (
      skipMarkerWait: boolean,
    ): Promise<{
      readonly ok: boolean;
      readonly dirtyFailed?: boolean | undefined;
      readonly error?: unknown;
      readonly serverUpdatedAt?: string | null | undefined;
      readonly expectedBaseBody?: string | undefined;
    }> => {
      clearDebounce();
      if (!skipMarkerWait && markerAppendIdleRef.current !== null) {
        await markerAppendIdleRef.current.promise;
      }
      if (latestRef.current.stale) {
        return { ok: false, dirtyFailed: latestRef.current.dirty, error: latestRef.current.saveError ?? undefined };
      }
      let settledMerged: {
        readonly text: string;
        readonly basedOn: string | null;
        readonly dirty: boolean;
        readonly serverUpdatedAt: string | null;
      } | null = null;
      while (inFlightPromiseRef.current !== null) {
        const pending = inFlightPromiseRef.current;
        const settled = await pending.promise;
        if (settled !== null) {
          // Always reconcile settled stamp and queued 4H-1 markers even when Stop or navigation already unmounted
          // this component, so the final notesSave carries the latest text and basedOn without NOTES_STALE.
          settledMerged = applySettledSaveAndMarkersRef.current(settled);
          if (!settledMerged.dirty) {
            queuedSaveRef.current = false;
            return {
              ok: true,
              serverUpdatedAt: settledMerged.serverUpdatedAt,
              expectedBaseBody: sanitizeLiveNoteBody(savedRef.current.body),
            };
          }
        } else if (latestRef.current.stale) {
          return { ok: false, dirtyFailed: latestRef.current.dirty, error: latestRef.current.saveError ?? undefined };
        }
      }
      if (pendingMarkersRef.current.length > 0) {
        settledMerged = applyQueuedMarkersRef.current(pendingMarkersRef.current.splice(0));
      }
      clearDebounce();
      const cur = latestRef.current;
      if (cur.stale) return { ok: false, dirtyFailed: cur.dirty, error: cur.saveError ?? undefined };
      const baseText = settledMerged !== null ? settledMerged.text : cur.text;
      const isDirtyToSave = settledMerged !== null ? settledMerged.dirty : cur.dirty;
      if (!isDirtyToSave) {
        const cleanStamp = settledMerged !== null ? settledMerged.serverUpdatedAt : cur.basedOn;
        if (skipMarkerWait && !cur.notesReady) {
          return { ok: false, dirtyFailed: false };
        }
        return {
          ok: true,
          serverUpdatedAt: cleanStamp,
          expectedBaseBody: sanitizeLiveNoteBody(savedRef.current.body),
        };
      }

      // Take over any queued autosave so an earlier save's onSettled does not send a duplicate request with an outdated stamp.
      // Merge any deferred marker lines (held during IME composition) so a mid-composition flush never erases them on the server.
      queuedSaveRef.current = false;
      const rawText = mergeDeferredMarkerLines(baseText, deferredMarkerLinesRef.current);
      const bodyToSave = rawText.trim();
      const stamp = settledMerged !== null ? settledMerged.basedOn : cur.basedOn;
      const saveId = ++saveSeqRef.current;
      const req = orpc.meetings.results.notesSave.call(notesSaveInput(meetingId, rawText, stamp));
      let entry: { body: string; promise: Promise<SettledSaveSnapshot | null> } | null = null;
      const clearEntry = () => {
        if (entry !== null && inFlightPromiseRef.current === entry) inFlightPromiseRef.current = null;
      };
      const tracked = req.then(
        (done) => {
          clearEntry();
          return {
            saveId,
            rawText,
            bodyToSave,
            saved: done.saved,
            updatedAt: done.updatedAt,
          };
        },
        () => {
          clearEntry();
          return null;
        },
      );
      entry = { body: bodyToSave, promise: tracked };
      inFlightPromiseRef.current = entry;
      if (mountedRef.current) {
        setFlushError(null);
        setFlushing(true);
      }
      try {
        const done = await req;
        clearEntry();
        // Always reconcile settled state and any 4H-1 markers queued during this flush (skipping React state
        // setters automatically when unmounted).
        const reconciled = applySettledSaveAndMarkersRef.current({
          saveId,
          rawText,
          bodyToSave,
          saved: done.saved,
          updatedAt: done.updatedAt,
        });
        if (mountedRef.current) {
          setFlushError(null);
          saveResetRef.current();
          setSavedNotice(true);
        }
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key() });
        return {
          ok: true,
          serverUpdatedAt: reconciled.serverUpdatedAt,
          expectedBaseBody: sanitizeLiveNoteBody(savedRef.current.body),
        };
      } catch (err) {
        clearEntry();
        if (mountedRef.current) {
          const queued = pendingMarkersRef.current.splice(0);
          if (queued.length > 0) {
            applyQueuedMarkersRef.current(queued);
          }
          setFlushError(err);
          if (skipMarkerWait && !hasErrorCode(err, 'NOTES_STALE') && latestRef.current.dirty) {
            clearDebounce();
            debounceRef.current = setTimeout(() => {
              triggerSave();
            }, SCRATCHPAD_DEBOUNCE_MS);
          }
        }
        return { ok: false, dirtyFailed: true, error: err };
      } finally {
        clearEntry();
        if (mountedRef.current) setFlushing(false);
        if (mountedRef.current && queuedSaveRef.current && !markerAppendInFlightRef.current && !composingRef.current) {
          queuedSaveRef.current = false;
          setFlushTick((n) => n + 1);
        }
      }
    };

    const flush = async (): Promise<boolean> => (await flushInternal(false)).ok;
    flushRef.current = flush;

    const unregisterCoordinator = registerLiveScratchpadCoordinator(meetingId, {
      flushBeforeMarkerAppend: () => flushInternal(true),
      readBaselineForMarkerAppend: () => ({
        ok: latestRef.current.notesReady,
        serverUpdatedAt: savedRef.current.updatedAt,
        expectedBaseBody: sanitizeLiveNoteBody(savedRef.current.body),
      }),
      setMarkerAppendInFlight: (inFlight) => {
        markerAppendInFlightRef.current = inFlight;
        if (inFlight) {
          if (markerAppendIdleRef.current === null) {
            let resolveIdle!: () => void;
            const promise = new Promise<void>((res) => {
              resolveIdle = res;
            });
            markerAppendIdleRef.current = { promise, resolve: resolveIdle };
          }
        } else {
          const idle = markerAppendIdleRef.current;
          markerAppendIdleRef.current = null;
          idle?.resolve();
          if (mountedRef.current && queuedSaveRef.current && !composingRef.current) {
            queuedSaveRef.current = false;
            setFlushTick((n) => n + 1);
          }
        }
      },
    });

    // 4H-1 interop: when a live moment marker is appended for this meetingId, queue it while a save is in flight
    // (4H-2 overlap), defer controlled textarea mutation while IME composition is active, refuse blind rebase when
    // verifyAppendedBody flagged skipRebase, or apply immediately when idle while preserving caret position.
    const onMarkerAppended = (event: Event) => {
      const rawDetail = (event as CustomEvent<unknown>).detail;
      const skipRebase = Boolean(
        rawDetail && typeof rawDetail === 'object' && (rawDetail as { skipRebase?: unknown }).skipRebase === true,
      );
      const detail = parseLiveMarkerAppendedDetail(rawDetail);
      if (detail === null || detail.meetingId !== meetingId) return;
      if (skipRebase) {
        const key = orpc.meetings.results.notesGet.queryKey({ input: { meetingId } });
        void queryClient.invalidateQueries({ queryKey: key });
        return;
      }
      if (inFlightPromiseRef.current !== null) {
        pendingMarkersRef.current.push(detail);
        return;
      }
      if (composingRef.current) {
        // While composing, keep draftRef.current.text equal to the controlled textarea value and let
        // deferredMarkerLinesRef be the single source of truth for deferred marker lines so multiple markers
        // arriving mid-composition never duplicate on unmount or compositionend.
        const prevMatches =
          !Object.hasOwn(detail, 'previousUpdatedAt') ||
          detail.previousUpdatedAt === undefined ||
          detail.previousUpdatedAt === savedRef.current.updatedAt;
        if (prevMatches) {
          if (detail.updatedAt !== null) {
            const nextSavedBody =
              savedRef.current.body === detail.line || savedRef.current.body.endsWith(`\n${detail.line}`)
                ? savedRef.current.body
                : appendLineToNotesBody(savedRef.current.body, detail.line);
            supersededSavedStampRef.current = savedRef.current.updatedAt;
            savedRef.current = { body: nextSavedBody, updatedAt: detail.updatedAt };
            const key = orpc.meetings.results.notesGet.queryKey({ input: { meetingId } });
            queryClient.setQueryData<{ meetingId: string; body: string; updatedAt: string | null }>(key, (prev) => {
              if (!prev) return prev;
              const alreadyPresent = prev.body === detail.line || prev.body.endsWith(`\n${detail.line}`);
              return {
                meetingId,
                body: alreadyPresent ? prev.body : appendLineToNotesBody(prev.body, detail.line),
                updatedAt: detail.updatedAt,
              };
            });
            deferredBasedOnRef.current = detail.updatedAt;
            if (draftRef.current !== null) {
              draftRef.current = { text: draftRef.current.text, basedOn: detail.updatedAt };
            }
          }
          deferredMarkerLinesRef.current.push(detail.line);
        }
        const mergedText = mergeDeferredMarkerLines(
          draftRef.current?.text ?? savedRef.current.body,
          deferredMarkerLinesRef.current,
        );
        const nextBasedOn =
          deferredBasedOnRef.current ?? (draftRef.current ? draftRef.current.basedOn : savedRef.current.updatedAt);
        latestRef.current = {
          ...latestRef.current,
          text: mergedText,
          basedOn: nextBasedOn,
          dirty: draftRef.current !== null && mergedText.trim() !== savedRef.current.body.trim(),
          savedBody: savedRef.current.body,
        };
        return;
      }
      const prevRenderedText = latestRef.current.text;
      const el = areaRef.current;
      const hadFocus =
        mountedRef.current &&
        el !== null &&
        typeof document !== 'undefined' &&
        document.activeElement === el &&
        typeof el.selectionStart === 'number';
      const prevSelStart = hadFocus ? el.selectionStart : null;
      const prevSelEnd = hadFocus ? (typeof el.selectionEnd === 'number' ? el.selectionEnd : el.selectionStart) : null;
      const applied = applyQueuedMarkersRef.current([detail]);
      if (hadFocus && prevSelStart !== null && prevSelEnd !== null && applied.text !== prevRenderedText) {
        pendingSelectionRef.current = { start: prevSelStart, end: prevSelEnd };
      }
    };
    const hasWindowEvents =
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function' &&
      typeof window.removeEventListener === 'function';
    if (hasWindowEvents) {
      window.addEventListener(MEETING_LIVE_MARKER_APPENDED_EVENT, onMarkerAppended);
    }

    return () => {
      flushRef.current = null;
      const detach = () => {
        unregisterCoordinator();
        if (hasWindowEvents) {
          window.removeEventListener(MEETING_LIVE_MARKER_APPENDED_EVENT, onMarkerAppended);
        }
      };
      const pendingMarker = markerAppendIdleRef.current;
      if (markerAppendInFlightRef.current && pendingMarker !== null) {
        // Keep listener + coordinator alive until the in-flight marker append settles AND the final flush finishes
        // so ref-held typing is rebased cleanly and serialized with any queued second marker (zero NOTES_STALE).
        void pendingMarker.promise.then(() => {
          void flushInternal(true)
            .then((res) => {
              if (!res.ok && res.dirtyFailed && res.error) {
                toast(errorMessage(res.error), 'error');
              }
            })
            .finally(() => {
              detach();
            });
        });
        return;
      }
      detach();
      void flushInternal(false).then((res) => {
        if (!res.ok && res.dirtyFailed && res.error) {
          toast(errorMessage(res.error), 'error');
        }
      });
    };
  }, [flushRef, meetingId]);

  useEffect(() => {
    if (pendingSelectionRef.current !== null) {
      const sel = pendingSelectionRef.current;
      pendingSelectionRef.current = null;
      areaRef.current?.setSelectionRange?.(sel.start, sel.end);
      return;
    }
    if (pendingCursorRef.current === null) return;
    const pos = pendingCursorRef.current;
    pendingCursorRef.current = null;
    areaRef.current?.setSelectionRange?.(pos, pos);
  }, [text]);

  const insertCarryoverIntoScratchpad = async (markdown: string): Promise<CarryoverNotesInsertResult> => {
    if (latestRef.current.stale) {
      return { kind: 'stale' };
    }
    if (!latestRef.current.notesReady || composingRef.current) {
      return { kind: 'cancelled' };
    }
    const appended = appendCarryoverBlockToNotes(
      latestRef.current.text,
      markdown,
      NOTES_BODY_MAX,
    );
    if (appended.kind === 'full') {
      if (mountedRef.current) {
        setLimitError(null);
        setInsertAnnouncement({ kind: 'error', text: carryoverCopy.notesFull(NOTES_BODY_MAX) });
      }
      return { kind: 'full' };
    }
    if (appended.kind === 'already') {
      const persistedAlready =
        !latestRef.current.dirty &&
        appendCarryoverBlockToNotes(savedRef.current.body, markdown, NOTES_BODY_MAX).kind === 'already';
      if (persistedAlready) {
        if (mountedRef.current) {
          setLimitError(null);
          setInsertAnnouncement({ kind: 'status', text: carryoverCopy.alreadyInNotes });
        }
        return { kind: 'already' };
      }
      const flushFn = flushRef.current;
      const ok = flushFn ? await flushFn() : false;
      if (!mountedRef.current) return ok ? { kind: 'added' } : { kind: 'cancelled' };
      if (ok) {
        setInsertAnnouncement({ kind: 'status', text: carryoverCopy.addedToNotes });
        return { kind: 'added' };
      }
      return latestRef.current.stale
        ? { kind: 'stale' }
        : {
            kind: 'error',
            message: latestRef.current.saveError
              ? errorMessage(latestRef.current.saveError)
              : carryoverCopy.notesStale,
          };
    }

    const effectiveBase = deferredBasedOnRef.current ?? savedRef.current.updatedAt;
    const nextDraft = editNotes(draftRef.current, appended.nextBody, effectiveBase);
    if (deferredBasedOnRef.current !== null) {
      nextDraft.basedOn = deferredBasedOnRef.current;
    }
    draftRef.current = nextDraft;
    latestRef.current = {
      ...latestRef.current,
      text: nextDraft.text,
      basedOn: nextDraft.basedOn,
      dirty: nextDraft.text.trim() !== savedRef.current.body.trim(),
    };
    if (mountedRef.current) {
      setLimitError(null);
      setSavedNotice(false);
      setFlushError(null);
      setDraft(nextDraft);
    }
    const flushFn = flushRef.current;
    const ok = flushFn ? await flushFn() : false;
    if (!mountedRef.current) return ok ? { kind: 'added' } : { kind: 'cancelled' };
    if (ok) {
      setInsertAnnouncement({ kind: 'status', text: carryoverCopy.addedToNotes });
      return { kind: 'added' };
    }
    return latestRef.current.stale
      ? { kind: 'stale' }
      : {
          kind: 'error',
          message: latestRef.current.saveError
            ? errorMessage(latestRef.current.saveError)
            : carryoverCopy.notesStale,
        };
  };
  const insertCarryoverRef = useRef(insertCarryoverIntoScratchpad);
  insertCarryoverRef.current = insertCarryoverIntoScratchpad;

  useEffect(() => {
    return registerCarryoverNotesInserter(meetingId, (markdown) => insertCarryoverRef.current(markdown));
  }, [meetingId]);

  const handleInsertPendingCarryover = () => {
    if (
      pendingCarryover === null ||
      insertingCarryoverRef.current ||
      stale ||
      !latestRef.current.notesReady ||
      composingRef.current
    ) {
      return;
    }
    insertingCarryoverRef.current = true;
    const carryoverSeq = ++carryoverSeqRef.current;
    setInsertingCarryover(true);
    const markdown = pendingCarryover.markdown;
    void (async () => {
      try {
        const res = await insertCarryoverRef.current(markdown);
        if (!mountedRef.current || carryoverSeqRef.current !== carryoverSeq) return;
        if (res.kind === 'added' || res.kind === 'already') {
          clearPendingCarryoverAgenda({ orgSlug: slug, userId, agendaId });
          setPendingCarryover(null);
          areaRef.current?.focus?.();
        } else if (res.kind === 'full') {
          areaRef.current?.focus?.();
        }
      } finally {
        if (carryoverSeqRef.current === carryoverSeq) {
          insertingCarryoverRef.current = false;
          if (mountedRef.current) setInsertingCarryover(false);
        }
      }
    })();
  };

  const handleDismissPendingCarryover = () => {
    clearPendingCarryoverAgenda({ orgSlug: slug, userId, agendaId });
    setPendingCarryover(null);
  };

  const handleInsertHeadings = (headings: readonly string[]) => {
    const res = mergeTemplateHeadings(text, headings, NOTES_BODY_MAX);
    if (!res.ok) {
      if (res.reason === 'too_long') {
        const msg = parallelCopy.headingsLimitReached(NOTES_BODY_MAX);
        setLimitError(null);
        setInsertAnnouncement({ kind: 'error', text: msg });
      } else {
        setInsertAnnouncement({ kind: 'status', text: parallelCopy.headingsNoneAvailable });
      }
      areaRef.current?.focus?.();
      return;
    }
    if (res.addedCount === 0) {
      setLimitError(null);
      setInsertAnnouncement({ kind: 'status', text: parallelCopy.headingsAllPresent });
      areaRef.current?.focus?.();
      return;
    }
    setLimitError(null);
    setSavedNotice(false);
    setInsertAnnouncement({ kind: 'status', text: parallelCopy.headingsAdded(res.addedCount) });
    pendingCursorRef.current = res.cursor;
    setDraft((d) => editNotes(d, res.text, notes.data?.updatedAt ?? null));
    areaRef.current?.focus?.();
  };

  const handleQuickFormat = (action: QuickFormatAction) => {
    if (composingRef.current) return;
    const el = areaRef.current;
    const res = applyQuickNoteFormat(text, action, el?.selectionStart, el?.selectionEnd, NOTES_BODY_MAX);
    if (!res.ok) {
      setLimitError(t('record.scratchpad.limitReached', { max: String(NOTES_BODY_MAX) }));
      el?.focus?.();
      return;
    }
    if (res.text === text) {
      pendingCursorRef.current = null;
      el?.focus?.();
      el?.setSelectionRange?.(res.cursor, res.cursor);
      return;
    }
    setLimitError(null);
    setInsertAnnouncement(null);
    setSavedNotice(false);
    pendingCursorRef.current = res.cursor;
    setDraft((d) => editNotes(d, res.text, notes.data?.updatedAt ?? null));
    el?.focus?.();
  };

  const handleInsertTimestamp = () => {
    const stamp = formatElapsedTimestamp(recorderElapsedMs());
    const el = areaRef.current;
    const res = insertTimestampAtCursor(text, stamp, el?.selectionStart, el?.selectionEnd, NOTES_BODY_MAX);
    if (res.exceeded) {
      setLimitError(t('record.scratchpad.limitReached', { max: String(NOTES_BODY_MAX) }));
      el?.focus?.();
      return;
    }
    setLimitError(null);
    setInsertAnnouncement(null);
    setSavedNotice(false);
    pendingCursorRef.current = res.cursor;
    const nextDraft = editNotes(draftRef.current, res.text, savedRef.current.updatedAt);
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    el?.focus?.();
  };

  const handleInsertQuickTag = (tag: ScratchpadQuickTag) => {
    const el = areaRef.current;
    const res = insertScratchpadQuickTag(text, {
      elapsedMs: recorderElapsedMs(),
      tag,
      locale,
      selectionStart: el?.selectionStart,
      selectionEnd: el?.selectionEnd,
      maxCodePoints: NOTES_BODY_MAX,
    });
    if (!res.ok) {
      setLimitError(t('record.scratchpad.limitReached', { max: String(NOTES_BODY_MAX) }));
      el?.focus?.();
      return;
    }
    setLimitError(null);
    setInsertAnnouncement(null);
    setSavedNotice(false);
    pendingCursorRef.current = res.cursor;
    const nextDraft = editNotes(draftRef.current, res.value, savedRef.current.updatedAt);
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    el?.focus?.();
  };

  const copyableNotes = useMemo(() => sanitizeScratchpadForCopy(text), [text]);
  const handleCopyNotes = () => {
    if (copyableNotes === '') return;
    const seq = ++copySeqRef.current;
    void (async () => {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
      const ok = await copyPlainText(copyableNotes, clipboard);
      if (!copyMountedRef.current || copySeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopyState('copied');
        copyTimerRef.current = setTimeout(() => {
          if (!copyMountedRef.current || copySeqRef.current !== seq) return;
          setCopyState('idle');
          copyTimerRef.current = null;
        }, COPY_RESET_MS);
      } else {
        setCopyState('failed');
      }
    })();
  };

  const stampLabel = formatElapsedTimestamp(elapsedMs);
  const codePointCount = useMemo(() => countCodePoints(text), [text]);
  const bookmarks = useMemo(() => extractScratchpadBookmarks(text), [text]);
  const nearLimit = codePointCount >= Math.floor(NOTES_BODY_MAX * 0.9);
  const copyAnnouncement =
    copyState === 'copied'
      ? t('record.scratchpad.copiedStatus')
      : copyState === 'failed'
        ? t('record.scratchpad.copyFailed')
        : '';

  const effectiveLastSavedAt = lastLocalSavedAt ?? notes.data?.updatedAt ?? null;
  const autoSaveStatus = resolveAutoSaveStatus({
    isSaving: save.isPending || flushing,
    isStale: stale,
    hasError: Boolean(activeSaveError && !stale),
    isDirty: dirty,
    lastSavedAt: effectiveLastSavedAt,
    hasSavedNotice: savedNotice,
  });

  return (
    <Card data-testid="record-scratchpad">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle role="heading" aria-level={2} className="text-base font-medium">
              {t('record.scratchpad.title')}
            </CardTitle>
            {bookmarks.length > 0 && (
              <Badge variant="secondary" className="tabular-nums" data-testid="scratchpad-bookmark-count">
                {t('record.scratchpad.bookmarkCount', { count: String(bookmarks.length) })}
              </Badge>
            )}
          </div>
          <MeetingLiveAutoSaveStatus
            status={autoSaveStatus}
            lastSavedAt={effectiveLastSavedAt}
            onRetry={() => {
              if (!latestRef.current.dirty && !latestRef.current.stale) {
                setFlushError(null);
                save.reset();
                return;
              }
              triggerSave();
            }}
          />
        </div>
        <CardDescription className="text-xs text-muted-foreground">
          {t('record.scratchpad.private')}
        </CardDescription>
        <MeetingLiveParallelNotesHeader
          summaryTemplate={summaryTemplate}
          selectedPlaybookId={selectedPlaybookId}
          isServerCustomTemplate={isServerCustomTemplate}
          customTemplateName={customTemplateName}
          customTemplateHeadings={customTemplateHeadings}
          sync={templateSync}
          onBeforeSwitch={() => setInsertAnnouncement(null)}
          onInsertHeadings={(headings) => handleInsertHeadings(headings)}
          insertAnnouncement={insertAnnouncement}
        />
      </CardHeader>
      <CardContent className="space-y-3">
        {notes.error && <ErrorText>{errorMessage(notes.error)}</ErrorText>}
        {pendingCarryover !== null && (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 p-3 text-xs"
            data-testid="record-pending-carryover-banner"
          >
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-foreground">{carryoverCopy.pendingBannerTitle}</span>
                <Badge variant="secondary" className="tabular-nums">
                  {carryoverCopy.pendingBannerCount(pendingCarryover.itemCount)}
                </Badge>
              </div>
              <p className="text-muted-foreground">{carryoverCopy.pendingBannerDesc}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                loading={insertingCarryover}
                disabled={insertingCarryover || stale || !notesReady}
                onClick={handleInsertPendingCarryover}
                data-testid="record-insert-carryover"
              >
                {insertingCarryover ? carryoverCopy.pendingInserting : carryoverCopy.pendingInsertButton}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11"
                disabled={insertingCarryover}
                onClick={handleDismissPendingCarryover}
                data-testid="record-dismiss-carryover"
              >
                {carryoverCopy.pendingDismissButton}
              </Button>
            </div>
          </div>
        )}
        <MeetingLiveNotesToolbar onFormat={handleQuickFormat} />
        <Textarea
          ref={areaRef}
          aria-label={t('record.scratchpad.title')}
          aria-describedby={capacityId}
          aria-keyshortcuts="Alt+T"
          placeholder={t('record.scratchpad.placeholder')}
          value={text}
          maxLength={NOTES_BODY_MAX * 2}
          rows={5}
          onChange={(e) => {
            pendingCursorRef.current = null;
            // The autosave below sends the text as typed, so the typed length has to fit too, not only the cleaned one.
            if (!withinNotesLimit(e.target.value) || countCodePoints(e.target.value) > NOTES_BODY_MAX) {
              setLimitError(t('record.scratchpad.limitReached', { max: String(NOTES_BODY_MAX) }));
              return;
            }
            pendingSelectionRef.current = null;
            setLimitError(null);
            setInsertAnnouncement(null);
            setSavedNotice(false);
            setFlushError(null);
            const effectiveBase = deferredBasedOnRef.current ?? savedRef.current.updatedAt;
            const nextDraft = editNotes(draftRef.current, e.target.value, effectiveBase);
            if (deferredBasedOnRef.current !== null) {
              nextDraft.basedOn = deferredBasedOnRef.current;
            }
            draftRef.current = nextDraft;
            const latestText = composingRef.current
              ? mergeDeferredMarkerLines(nextDraft.text, deferredMarkerLinesRef.current)
              : nextDraft.text;
            latestRef.current = {
              ...latestRef.current,
              text: latestText,
              basedOn: nextDraft.basedOn,
              dirty: latestText.trim() !== savedRef.current.body.trim(),
            };
            setDraft(nextDraft);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const deferredLines = deferredMarkerLinesRef.current.splice(0, deferredMarkerLinesRef.current.length);
            const deferredBasedOn = deferredBasedOnRef.current;
            deferredBasedOnRef.current = null;
            if (deferredLines.length > 0 || deferredBasedOn !== null) {
              const el = e.currentTarget;
              const mergedText = mergeDeferredMarkerLines(el.value, deferredLines);
              // Only arm pendingSelectionRef when the textarea value is actually changing; otherwise a stale
              // selection offset would jump the caret backward on the user's next keystroke.
              if (mergedText !== el.value && typeof el.selectionStart === 'number') {
                pendingSelectionRef.current = {
                  start: el.selectionStart,
                  end: typeof el.selectionEnd === 'number' ? el.selectionEnd : el.selectionStart,
                };
              }
              const nextBasedOn =
                deferredBasedOn ?? (draftRef.current ? draftRef.current.basedOn : savedRef.current.updatedAt);
              const nextDraft: NotesDraft | null =
                mergedText === savedRef.current.body && nextBasedOn === savedRef.current.updatedAt
                  ? null
                  : { text: mergedText, basedOn: nextBasedOn };
              draftRef.current = nextDraft;
              latestRef.current = {
                ...latestRef.current,
                text: mergedText,
                basedOn: nextBasedOn,
                dirty: nextDraft !== null && nextDraft.text.trim() !== savedRef.current.body.trim(),
              };
              setDraft(nextDraft);
            }
            if (mountedRef.current && queuedSaveRef.current && !markerAppendInFlightRef.current) {
              queuedSaveRef.current = false;
              setFlushTick((n) => n + 1);
            }
          }}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key.toLowerCase() === 't' || e.code === 'KeyT')) {
              e.preventDefault();
              handleInsertTimestamp();
            }
          }}
          onBlur={() => triggerSave()}
          data-testid="scratchpad-textarea"
        />
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">{t('record.scratchpad.insertTimestampShortcut')}</span>
          <span
            id={capacityId}
            className={`tabular-nums ${codePointCount >= NOTES_BODY_MAX ? 'font-medium text-destructive' : nearLimit ? 'font-medium text-foreground' : 'text-muted-foreground'}`}
            data-testid="scratchpad-capacity"
          >
            {t('record.scratchpad.capacity', { count: String(codePointCount), max: String(NOTES_BODY_MAX) })}
          </span>
        </div>
        {limitError && <ErrorText>{limitError}</ErrorText>}
        {activeSaveError != null && <ErrorText>{errorMessage(activeSaveError)}</ErrorText>}
        {stale && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            onClick={() => {
              draftRef.current = null;
              setDraft(null);
              setLastLocalSavedAt(null);
              setFlushError(null);
              save.reset();
              void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key() });
              areaRef.current?.focus?.();
            }}
            data-testid="scratchpad-reload-latest"
          >
            {t('notes.reloadLatest')}
          </Button>
        )}
        <div
          className="flex flex-wrap items-center gap-2"
          role="group"
          aria-label={t('record.scratchpad.quickTagsLabel')}
          data-testid="scratchpad-quick-tags"
        >
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 font-mono"
            aria-label={t('record.scratchpad.insertTimestampLabel', { time: stampLabel })}
            aria-keyshortcuts="Alt+T"
            onClick={handleInsertTimestamp}
            data-testid="scratchpad-insert-timestamp"
          >
            {t('record.scratchpad.insertTimestamp', { time: stampLabel })}
          </Button>
          {SCRATCHPAD_QUICK_TAGS.map((tag) => {
            const tagLabel = t(`record.scratchpad.tags.${tag}`);
            return (
              <Button
                key={tag}
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                aria-label={t('record.scratchpad.insertTagLabel', { tag: tagLabel, time: stampLabel })}
                onClick={() => handleInsertQuickTag(tag)}
                data-testid={`scratchpad-tag-${tag}`}
              >
                {tagLabel}
              </Button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={save.isPending}
            disabled={!dirty || stale}
            onClick={() => triggerSave()}
            data-testid="scratchpad-save"
          >
            {save.isPending ? t('record.scratchpad.saving') : t('record.scratchpad.save')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            disabled={copyableNotes === ''}
            onClick={handleCopyNotes}
            data-testid="scratchpad-copy"
          >
            {copyState === 'copied' ? t('record.scratchpad.copied') : t('record.scratchpad.copy')}
          </Button>
          <span
            role="status"
            aria-live="polite"
            className={copyState === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
            data-testid="scratchpad-copy-status"
          >
            {copyAnnouncement}
          </span>
          {savedNotice && !dirty && !save.isPending && !flushing && !activeSaveError && (
            <span role="status" className="text-xs text-muted-foreground" data-testid="scratchpad-saved">
              {t('record.scratchpad.saved')}
            </span>
          )}
        </div>
        <MeetingLiveHandoffFooter
          summaryTemplate={summaryTemplate}
          activePlaybook={templateSync.activePlaybook}
          isServerCustomTemplate={isServerCustomTemplate}
          customTemplateName={customTemplateName}
        />
      </CardContent>
    </Card>
  );
}

export function MeetingRecordPage({ nowMs }: { nowMs?: number } = {}) {
  const t = useTranslations('meetings');
  const locale = resolveQuickTitleLocale(useLocale());
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const { userId } = useMe();
  const scope = userId ? `${slug}:${userId}` : null;

  // The recorder is app-level: this is only its view. It keeps recording when this screen is left.
  const recorder = useSyncExternalStore(subscribeRecorder, getRecorderSnapshot, getRecorderSnapshot);
  const phase = recorder.phase;
  const activeMeetingId = typeof recorder.meetingId === 'string' && recorder.meetingId !== '' ? recorder.meetingId : null;
  const initialLivePlaybook = activeMeetingId
    ? getLiveRecordingPlaybookState(slug, userId, activeMeetingId)
    : null;
  const initialLiveTemplate = activeMeetingId
    ? getLiveRecordingTemplateState(slug, userId, activeMeetingId)
    : null;
  // A booking opens this screen with its title, contact and calendar event (L1, #2587); project, customer, and deal pages can also prefill context targets (#8913).
  const prefill = useSearch({ strict: false }) as RecordPrefill;
  const urlAgendaId = prefill.agendaId?.trim() || undefined;
  const hasUrlAgenda = urlAgendaId !== undefined;
  const [mode, setMode] = useState<'live' | 'upload'>('live');
  const [title, setTitle] = useState(prefill.title ?? '');
  const [selectedAgenda, setSelectedAgenda] = useState<{ id: string; title: string } | null>(null);
  const activeAgendaId = urlAgendaId ?? selectedAgenda?.id;
  const [language, setLanguage] = useState<MeetingLanguage>('vi');
  const [visibility, setVisibility] = useState<MeetingVisibility>('attendees');
  // The minutes template (A4, #3162): the general summary unless the recorder picks another; changeable live or later on the meeting's page.
  const [summaryTemplate, setSummaryTemplate] = useState<BuiltInSummaryTemplate>(() => initialLiveTemplate ?? 'general');
  const [selectedPlaybookId, setSelectedPlaybookId] = useState<string>(() => initialLivePlaybook?.playbookId ?? '');
  const [tickedPlaybookCues, setTickedPlaybookCues] = useState<ReadonlySet<number>>(
    () => initialLivePlaybook?.tickedCues ?? new Set(),
  );
  const hydratedLiveKeyRef = useRef<string | null>(
    (initialLivePlaybook || initialLiveTemplate) && userId && activeMeetingId ? `${slug}:${userId}:${activeMeetingId}` : null,
  );
  const [context, setContext] = useState<MeetingContextValue>(() => ({
    projectId: normalizePrefillId(prefill.projectId),
    partyId: normalizePrefillId(prefill.partyId),
    dealId: normalizePrefillId(prefill.dealId),
  }));
  const activePhase = phase === 'recording' || phase === 'paused' || phase === 'uploading' || phase === 'starting';
  const displayedContext: MeetingContextValue = activePhase && recorder.context ? recorder.context : context;
  const contextData = useMeetingContextData(displayedContext);
  const [withVideo, setWithVideo] = useState(false);
  // Optional microphone chosen during the pre-record test (#12632).
  const [selectedAudioDeviceId, setSelectedAudioDeviceId] = useState<string>('');
  const stopMicProbeRef = useRef<(() => void) | null>(null);
  const publishedAudioStream = useSyncExternalStore(
    subscribeActiveRecordingAudioStream,
    readActiveRecordingAudioStream,
    readActiveRecordingAudioStream,
  );
  const activeAudioStream = recorder.stream ?? publishedAudioStream;
  // Off at every visit and never remembered: ticked for one recording only.
  const [liveNotes, setLiveNotes] = useState(false);
  const [consentMethod, setConsentMethod] = useState<LiveConsentMethod | ''>('');
  const [consentAgreed, setConsentAgreed] = useState(false);
  // Default standard orgs start in 1 click without a consent box (#9908); strict orgs require an explicit written method and confirmation (#3160).
  const consentPolicy = useConsentPolicy();
  const strictConsent = consentPolicy !== 'standard';
  const prevStrictRef = useRef(strictConsent);
  useEffect(() => {
    const enteringStrict = !prevStrictRef.current && strictConsent;
    prevStrictRef.current = strictConsent;
    if (strictConsent && (enteringStrict || consentMethod === 'told_at_start')) {
      setConsentMethod('');
      if (enteringStrict) setConsentAgreed(false);
    }
  }, [strictConsent, consentMethod]);
  const [uploadAudioFile, setUploadAudioFile] = useState<File | null>(null);
  const [uploadVideoFile, setUploadVideoFile] = useState<File | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ kind: 'audio' | 'video'; progress: MeetingUploadProgress } | null>(null);
  const [uploadCancelledKind, setUploadCancelledKind] = useState<'audio' | 'video' | null>(null);
  const [uploadFailedKind, setUploadFailedKind] = useState<'audio' | 'video' | null>(null);
  const [audioValidationError, setAudioValidationError] = useState<MeetingMediaValidationError | null>(null);
  const [videoValidationError, setVideoValidationError] = useState<MeetingMediaValidationError | null>(null);
  // Synchronous lock (a double click lands before React re-renders) and a sequence that retires an upload when the org changes.
  const uploadingFileRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const abortedFilesByKindRef = useRef<{ audio: Set<File>; video: Set<File> }>({ audio: new Set(), video: new Set() });
  const uploadProgressRef = useRef<{ kind: 'audio' | 'video'; progress: MeetingUploadProgress } | null>(null);
  const uploadSeqRef = useRef(0);
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const uploadedMeetingIdRef = useRef<string | null>(null);
  const uploadedKindsRef = useRef<Set<'audio' | 'video'>>(new Set());
  const [uploadMeetingCreated, setUploadMeetingCreated] = useState(false);
  const [uploadedKinds, setUploadedKinds] = useState<ReadonlyArray<'audio' | 'video'>>([]);
  // A refusal from this screen's own checks; the recorder's own messages come with its snapshot.
  const [formError, setFormError] = useState<string | null>(null);
  const error = formError ?? recorder.error;
  const [batchUploading, setBatchUploading] = useState(false);
  const [batchStatus, setBatchStatus] = useState<string | null>(null);
  const batchUploadingRef = useRef(false);
  const batchSeqRef = useRef(0);
  // Another org: the meeting a failed upload created and the files picked belong to the org left, never to this one.
  const prevUploadSlugRef = useRef(slug);
  useEffect(() => {
    if (prevUploadSlugRef.current === slug) return;
    prevUploadSlugRef.current = slug;
    stopMicProbeRef.current?.();
    uploadSeqRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    abortedFilesByKindRef.current = { audio: new Set(), video: new Set() };
    uploadProgressRef.current = null;
    uploadingFileRef.current = false;
    batchSeqRef.current += 1;
    batchUploadingRef.current = false;
    setBatchUploading(false);
    setBatchStatus(null);
    uploadedMeetingIdRef.current = null;
    uploadedKindsRef.current = new Set();
    setUploadingFile(false);
    setUploadProgress(null);
    setUploadCancelledKind(null);
    setUploadFailedKind(null);
    setAudioValidationError(null);
    setVideoValidationError(null);
    setUploadMeetingCreated(false);
    setUploadedKinds([]);
    setUploadAudioFile(null);
    setUploadVideoFile(null);
    setFormError(null);
    clearLiveRecordingPlaybookState();
    clearLiveRecordingTemplateState();
    recordingAgendaByMeetingId.clear();
    hydratedLiveKeyRef.current = null;
    setSummaryTemplate('general');
    setSelectedPlaybookId('');
    setTickedPlaybookCues(new Set());
    // Project, customer and deal ids picked in the org left do not exist in this one.
    setContext({
      projectId: normalizePrefillId(prefill.projectId),
      partyId: normalizePrefillId(prefill.partyId),
      dealId: normalizePrefillId(prefill.dealId),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);
  const titleLocked = phase !== 'idle' || uploadingFile || uploadMeetingCreated;
  const isIdleForm = !titleLocked;
  const modulesVersion = useModulesVersion();
  const meetingsEnabled = useMemo(() => {
    void modulesVersion;
    try {
      return installedModules().includes('meetings');
    } catch {
      return false;
    }
  }, [modulesVersion]);
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    ...READ_ONCE,
    retry: false,
  });
  const canReadAgenda = orgQuery.data !== undefined && orgQuery.data.role !== 'viewer';
  const quickPickQueryEnabled = isIdleForm && !hasUrlAgenda && meetingsEnabled && canReadAgenda;
  const upcomingAgendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: quickPickQueryEnabled,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const upcomingEvents = useMemo(
    () =>
      quickPickQueryEnabled && upcomingAgendaQuery.data?.enabled === true && !upcomingAgendaQuery.error
        ? selectUpcomingQuickPickEvents(upcomingAgendaQuery.data.events, MAX_UPCOMING_QUICK_PICK)
        : [],
    [quickPickQueryEnabled, upcomingAgendaQuery.data, upcomingAgendaQuery.error],
  );
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  useEffect(() => {
    if (nowMs !== undefined || upcomingEvents.length === 0) return;
    setLiveNowMs(Date.now());
    const timer = setInterval(() => setLiveNowMs(Date.now()), COUNTDOWN_TICK_MS);
    return () => clearInterval(timer);
  }, [nowMs, upcomingEvents.length]);
  const effectiveNowMs = nowMs ?? liveNowMs;
  const navKey = `${slug ?? ''}\0${urlAgendaId ?? ''}\0${prefill.title ?? ''}`;
  const prevNavKeyRef = useRef(navKey);
  useEffect(() => {
    if (prevNavKeyRef.current === navKey) return;
    prevNavKeyRef.current = navKey;
    setSelectedAgenda(null);
    if (phase === 'idle' && !uploadingFile && !uploadMeetingCreated) {
      setTitle(prefill.title ?? '');
      setConsentMethod('');
      setConsentAgreed(false);
    }
  }, [navKey, phase, uploadingFile, uploadMeetingCreated, prefill.title]);

  const handleTitleChange = (next: string) => {
    if (titleLocked) return;
    setTitle(next);
    if (selectedAgenda !== null && next.trim() === '') {
      setSelectedAgenda(null);
    }
  };

  const handleQuickTitle = () => {
    if (titleLocked) return;
    setFormError(null);
    setSelectedAgenda(null);
    setTitle(formatQuickMeetingTitle(locale));
  };

  const handlePickAgenda = (event: QuickPickAgendaEvent) => {
    if (titleLocked) return;
    setFormError(null);
    if (selectedAgenda?.id === event.id) {
      const prevTitle = selectedAgenda.title;
      setSelectedAgenda(null);
      setTitle((current) => (current.trim() === prevTitle.trim() ? '' : current));
      return;
    }
    const pickedTitle = event.title !== '' ? event.title : t('agenda.untitled');
    setSelectedAgenda({ id: event.id, title: pickedTitle });
    setTitle(pickedTitle);
  };

  const handleClearAgenda = () => {
    if (titleLocked || selectedAgenda === null) return;
    const prevTitle = selectedAgenda.title;
    setSelectedAgenda(null);
    setTitle((current) => (current.trim() === prevTitle.trim() ? '' : current));
  };
  const handleSelectPlaybook = (playbook: MeetingPlaybook | null) => {
    if (titleLocked && playbook !== null) return;
    const nextId = playbook?.id ?? '';
    const empty = new Set<number>();
    setSelectedPlaybookId(nextId);
    setTickedPlaybookCues(empty);
    if (activeMeetingId !== null) {
      setLiveRecordingPlaybookState(
        slug,
        userId,
        activeMeetingId,
        nextId === '' ? null : { playbookId: nextId, tickedCues: empty },
      );
    }
    if (playbook) {
      setSummaryTemplate(playbook.baseTemplate);
    }
  };
  const handleTogglePlaybookCue = (index: number) => {
    setTickedPlaybookCues((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      if (activeMeetingId !== null && selectedPlaybookId !== '') {
        setLiveRecordingPlaybookState(slug, userId, activeMeetingId, {
          playbookId: selectedPlaybookId,
          tickedCues: next,
        });
      }
      return next;
    });
  };
  const [elapsed, setElapsed] = useState(0);
  const [recoverable, setRecoverable] = useState<RecordingMeta[]>([]);
  const busyId = recorder.busyId;
  const prevActiveMeetingIdRef = useRef<string | null>(activeMeetingId);
  useEffect(() => {
    const prev = prevActiveMeetingIdRef.current;
    if (prev !== activeMeetingId) {
      prevActiveMeetingIdRef.current = activeMeetingId;
      if (prev !== null) {
        clearLiveRecordingPlaybookState();
        clearLiveRecordingTemplateState();
        hydratedLiveKeyRef.current = null;
        if (activeMeetingId !== null) {
          const stored = getLiveRecordingPlaybookState(slug, userId, activeMeetingId);
          const storedTemplate = getLiveRecordingTemplateState(slug, userId, activeMeetingId);
          setSummaryTemplate(storedTemplate ?? 'general');
          setSelectedPlaybookId(stored?.playbookId ?? '');
          setTickedPlaybookCues(stored?.tickedCues ?? new Set());
        } else {
          setSummaryTemplate('general');
          setSelectedPlaybookId('');
          setTickedPlaybookCues(new Set());
        }
        return;
      }
      const empty = new Set<number>();
      setTickedPlaybookCues(empty);
      if (activeMeetingId !== null) {
        setLiveRecordingTemplateState(slug, userId, activeMeetingId, summaryTemplate);
        if (selectedPlaybookId !== '') {
          setLiveRecordingPlaybookState(slug, userId, activeMeetingId, {
            playbookId: selectedPlaybookId,
            tickedCues: empty,
          });
        }
        if (userId) hydratedLiveKeyRef.current = `${slug}:${userId}:${activeMeetingId}`;
      }
      return;
    }
    if (activeMeetingId !== null && userId) {
      const liveKey = `${slug}:${userId}:${activeMeetingId}`;
      if (hydratedLiveKeyRef.current !== liveKey) {
        hydratedLiveKeyRef.current = liveKey;
        const storedTemplate = getLiveRecordingTemplateState(slug, userId, activeMeetingId);
        if (storedTemplate !== null) {
          setSummaryTemplate(storedTemplate);
        } else {
          setLiveRecordingTemplateState(slug, userId, activeMeetingId, summaryTemplate);
        }
        const stored = getLiveRecordingPlaybookState(slug, userId, activeMeetingId);
        if (stored && selectedPlaybookId === '' && tickedPlaybookCues.size === 0) {
          setSelectedPlaybookId(stored.playbookId);
          setTickedPlaybookCues(stored.tickedCues);
        } else if (selectedPlaybookId !== '') {
          setLiveRecordingPlaybookState(slug, userId, activeMeetingId, {
            playbookId: selectedPlaybookId,
            tickedCues: tickedPlaybookCues,
          });
        }
      }
    }
  }, [activeMeetingId, slug, userId, summaryTemplate, selectedPlaybookId, tickedPlaybookCues]);
  // Hydrate the active meeting's server-side summaryTemplate so leaving during `starting` or editing the template
  // on the meeting detail page mid-recording keeps the live switcher and handoff footer accurate.
  const activeMeetingQuery = useQuery({
    ...orpc.meetings.get.queryOptions({ input: { meetingId: activeMeetingId ?? '' } }),
    enabled: (phase === 'recording' || phase === 'paused') && activeMeetingId !== null,
    ...READ_ONCE,
    retry: false,
  });
  const rawServerSummaryTemplate =
    typeof activeMeetingQuery.data?.summaryTemplate === 'string' ? activeMeetingQuery.data.summaryTemplate : null;
  const liveTemplateSync = useLiveTemplatePlaybookSync({
    orgSlug: slug,
    userId,
    meetingId: activeMeetingId,
    summaryTemplate,
    selectedPlaybookId,
    tickedPlaybookCues,
    serverIsCustomTemplate: rawServerSummaryTemplate === 'custom',
    onCommitSelection: ({ summaryTemplate: nextTemplate, selectedPlaybookId: nextPlaybookId, tickedCues: nextTickedCues }) => {
      setSummaryTemplate(nextTemplate);
      const nextCues = nextTickedCues ? new Set(nextTickedCues) : new Set<number>();
      if (nextPlaybookId !== selectedPlaybookId || nextTickedCues !== undefined) {
        setSelectedPlaybookId(nextPlaybookId);
        setTickedPlaybookCues(nextCues);
      }
    },
  });
  const isServerCustomTemplate = rawServerSummaryTemplate === 'custom' && !liveTemplateSync.isSwitching;
  const serverCustomTemplateName =
    isServerCustomTemplate && typeof activeMeetingQuery.data?.minutesTemplate?.name === 'string'
      ? activeMeetingQuery.data.minutesTemplate.name
      : null;
  const serverCustomTemplateHeadings = useMemo(
    () =>
      isServerCustomTemplate && Array.isArray(activeMeetingQuery.data?.minutesTemplate?.sections)
        ? activeMeetingQuery.data.minutesTemplate.sections
            .map((section) => (typeof section?.title === 'string' ? section.title : ''))
            .filter((title) => title.trim() !== '')
        : [],
    [activeMeetingQuery.data?.minutesTemplate?.sections, isServerCustomTemplate],
  );
  const serverSummaryTemplate: BuiltInSummaryTemplate | null =
    rawServerSummaryTemplate !== null &&
    (MEETING_SUMMARY_TEMPLATES as readonly string[]).includes(rawServerSummaryTemplate)
      ? (rawServerSummaryTemplate as BuiltInSummaryTemplate)
      : null;
  const lastSyncedServerTemplateRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeMeetingId === null || rawServerSummaryTemplate === null || liveTemplateSync.isSwitching) return;
    if (rawServerSummaryTemplate === 'custom') {
      const customKey = `${slug}:${activeMeetingId}:custom`;
      if (lastSyncedServerTemplateRef.current !== customKey) {
        lastSyncedServerTemplateRef.current = customKey;
        if (selectedPlaybookId !== '') {
          setSelectedPlaybookId('');
          setTickedPlaybookCues(new Set());
          setLiveRecordingPlaybookState(slug, userId, activeMeetingId, null);
        }
      }
      return;
    }
    if (serverSummaryTemplate === null) return;
    const serverKey = `${slug}:${activeMeetingId}:${serverSummaryTemplate}`;
    const serverChanged = lastSyncedServerTemplateRef.current !== serverKey;
    if (serverChanged) {
      lastSyncedServerTemplateRef.current = serverKey;
      if (summaryTemplate !== serverSummaryTemplate) {
        setSummaryTemplate(serverSummaryTemplate);
        setLiveRecordingTemplateState(slug, userId, activeMeetingId, serverSummaryTemplate);
      }
      if (
        liveTemplateSync.activePlaybook !== null &&
        liveTemplateSync.activePlaybook.baseTemplate !== serverSummaryTemplate
      ) {
        setSelectedPlaybookId('');
        setTickedPlaybookCues(new Set());
        setLiveRecordingPlaybookState(slug, userId, activeMeetingId, null);
      }
    }
  }, [
    activeMeetingId,
    liveTemplateSync.activePlaybook,
    liveTemplateSync.isSwitching,
    rawServerSummaryTemplate,
    selectedPlaybookId,
    serverSummaryTemplate,
    slug,
    summaryTemplate,
    userId,
  ]);
  const flushScratchpadRef = useRef<(() => Promise<boolean>) | null>(null);

  const store = useMemo<ChunkStore | null>(() => {
    try {
      return typeof indexedDB === 'undefined' ? null : createIndexedDbChunkStore();
    } catch {
      return null;
    }
  }, []);
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    // A message from an earlier recording (stopped early, upload failed) was shown when it happened; it does not wait here for the next visit.
    if (getRecorderSnapshot().phase === 'idle') clearRecorderError();
    return () => {
      unmounted.current = true;
    };
  }, []);

  // Only the latest read for the current member and org may fill the list: a slower read for the org just left is dropped.
  const recoverSeqRef = useRef(0);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const refreshRecoverable = async () => {
    const seq = ++recoverSeqRef.current;
    // The scope at call time, not the one a caller closed over before an await.
    const requestedScope = scopeRef.current;
    if (!store || !requestedScope) {
      if (!unmounted.current) setRecoverable([]);
      return;
    }
    const metas = await store.list(requestedScope).catch(() => []);
    if (unmounted.current || recoverSeqRef.current !== seq || scopeRef.current !== requestedScope) return;
    setRecoverable(metas.filter((m) => isOwnRecording(m.id) || Date.now() - m.updatedAt > LIVE_WITHIN_MS));
  };

  useEffect(() => {
    setRecoverable([]);
    void refreshRecoverable();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, scope]);

  // A recording another tab (or the page before a reload) was writing is offered once its heartbeat is stale, so look again while idle.
  useEffect(() => {
    if (phase !== 'idle') return;
    const poll = setInterval(() => void refreshRecoverable(), 5000);
    return () => clearInterval(poll);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, store, scope]);

  // An upload that finished (or failed) leaves the copy on the device or clears it: read the list again.
  useEffect(() => {
    if (phase === 'idle' && busyId === null) void refreshRecoverable();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, busyId]);

  // The timer on screen; the clock itself is exact (it lives in the controller), this only repaints it.
  useEffect(() => {
    if (phase !== 'recording') {
      setElapsed(recorderElapsedMs());
      return;
    }
    const timer = setInterval(() => setElapsed(recorderElapsedMs()), 500);
    return () => clearInterval(timer);
  }, [phase]);

  const cleanedTitle = sanitizeRecordingTitle(title);
  const effectiveConsentMethod: LiveConsentMethod | '' = strictConsent
    ? (WRITTEN_CONSENT_METHODS as readonly string[]).includes(consentMethod)
      ? consentMethod
      : ''
    : 'told_at_start';
  const effectiveConsentAgreed = strictConsent ? consentAgreed : true;
  const blocker = startBlocker({ title: cleanedTitle, consentMethod: effectiveConsentMethod, consentAgreed: effectiveConsentAgreed });
  const unsupported = typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia || !store;

  const start = async () => {
    setFormError(null);
    clearRecorderError();
    // The gate: the button is disabled without these, and the handler checks again.
    if (blocker !== null) {
      setFormError(t(blocker === 'title' ? 'form.titleRequired' : blocker === 'consentMethod' ? 'form.consentMethodRequired' : 'form.consentRequired'));
      return;
    }
    if (unsupported || !store || !scope) {
      setFormError(t('record.unsupported'));
      return;
    }
    // Release any active pre-record mic probe stream/AudioContext deterministically before opening capture (#12632).
    stopMicProbeRef.current?.();
    const selectedContext = meetingContextPayload(context, contextData);
    const startPrefill: RecordPrefill = activeAgendaId !== undefined ? { ...prefill, agendaId: activeAgendaId } : prefill;
    await startRecording({
      store,
      scope,
      slug,
      title: cleanedTitle,
      language,
      visibility,
      summaryTemplate,
      withVideo,
      liveNotes,
      consentMethod: effectiveConsentMethod as LiveConsentMethod,
      ...(selectedAudioDeviceId !== '' ? { audioDeviceId: selectedAudioDeviceId } : {}),
      projectId: selectedContext.projectId ?? '',
      partyId: selectedContext.partyId ?? '',
      dealId: selectedContext.dealId ?? '',
      prefill: startPrefill,
    });
    const started = getRecorderSnapshot();
    if (started.meetingId) {
      recordingAgendaByMeetingId.set(started.meetingId, startPrefill.agendaId ?? null);
    }
  };

  const cancelUpload = () => {
    const active = uploadProgressRef.current;
    if (active !== null && active.progress.percent >= 100 && !active.progress.retrying) return;
    uploadAbortRef.current?.abort();
  };

  const handleUpload = async () => {
    if (uploadingFileRef.current) return;
    setFormError(null);
    setUploadCancelledKind(null);
    setUploadFailedKind(null);
    clearRecorderError();
    if (blocker !== null) {
      setFormError(t(blocker === 'title' ? 'form.titleRequired' : blocker === 'consentMethod' ? 'form.consentMethodRequired' : 'form.consentRequired'));
      return;
    }
    if (!uploadAudioFile) {
      setFormError(t('record.uploadFileRequired'));
      return;
    }
    const blockingMediaError = audioValidationError ?? (withVideo ? videoValidationError : null);
    if (blockingMediaError !== null) {
      const errorKind = audioValidationError !== null ? 'audio' : 'video';
      setFormError(
        blockingMediaError === 'empty'
          ? t('record.mediaUpload.errors.empty')
          : blockingMediaError === 'type'
            ? t(errorKind === 'audio' ? 'record.mediaUpload.errors.typeAudio' : 'record.mediaUpload.errors.typeVideo')
            : t(errorKind === 'audio' ? 'record.mediaUpload.errors.tooLargeAudio' : 'record.mediaUpload.errors.tooLargeVideo'),
      );
      return;
    }
    const seq = ++uploadSeqRef.current;
    const startSlug = slug;
    // Same org and still the latest upload: may touch the shared upload state. Mounted too: may repaint or navigate.
    const current = () => slugRef.current === startSlug && uploadSeqRef.current === seq;
    const live = () => !unmounted.current && current();
    uploadingFileRef.current = true;
    const audioFile = uploadAudioFile;
    const videoFile = uploadVideoFile;
    let activeKind: 'audio' | 'video' | null = null;
    try {
      setUploadingFile(true);
      const selectedContext = meetingContextPayload(context, contextData);
      if (!uploadedMeetingIdRef.current) {
        const made = await orpc.meetings.create.call({
          title: cleanedTitle,
          language,
          visibility,
          keepVideo: withVideo,
          summaryTemplate,
          consentMethod: effectiveConsentMethod as LiveConsentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          ...selectedContext,
        });
        if (!current()) return;
        uploadedMeetingIdRef.current = made.meetingId;
        if (live()) setUploadMeetingCreated(true);
        const extraLinks = [
          ...(prefill.calendarEventId ? [orpc.meetings.links.add.call({ meetingId: made.meetingId, kind: 'calendar_event' as const, targetId: prefill.calendarEventId })] : []),
          ...(activeAgendaId ? [orpc.meetings.agenda.link.call({ agendaId: activeAgendaId, meetingId: made.meetingId })] : []),
        ];
        if (extraLinks.length > 0) {
          const results = await Promise.allSettled(extraLinks);
          if (results.some((r) => r.status === 'rejected') && live()) toast(t('links.prefillFailed'), 'error');
        }
        if (!current()) return;
      }
      const meetingId = uploadedMeetingIdRef.current;
      if (!uploadedKindsRef.current.has('audio')) {
        activeKind = 'audio';
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        const initialProgress = { loaded: 0, total: audioFile.size, percent: 0 };
        uploadProgressRef.current = { kind: 'audio', progress: initialProgress };
        if (live()) setUploadProgress({ kind: 'audio', progress: initialProgress });
        try {
          await uploadMeetingMedia(meetingId, 'audio', audioFile, undefined, undefined, {
            orgSlug: startSlug,
            signal: controller.signal,
            onProgress: (progress) => {
              if (!current()) return;
              uploadProgressRef.current = { kind: 'audio', progress };
              if (live()) setUploadProgress({ kind: 'audio', progress });
            },
          });
        } catch (err) {
          if (isMediaAlreadyRecorded(err)) {
            const seen = abortedFilesByKindRef.current.audio;
            if (Array.from(seen).some((prev) => prev !== audioFile) && live()) {
              toast(t('record.mediaUpload.keptPrevious'), 'success');
            }
          } else {
            throw err;
          }
        }
        if (!current()) return;
        abortedFilesByKindRef.current.audio.clear();
        uploadedKindsRef.current.add('audio');
        if (live()) setUploadedKinds([...uploadedKindsRef.current]);
      }
      if (withVideo && videoFile && !uploadedKindsRef.current.has('video')) {
        activeKind = 'video';
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        const initialProgress = { loaded: 0, total: videoFile.size, percent: 0 };
        uploadProgressRef.current = { kind: 'video', progress: initialProgress };
        if (live()) setUploadProgress({ kind: 'video', progress: initialProgress });
        try {
          await uploadMeetingMedia(meetingId, 'video', videoFile, undefined, undefined, {
            orgSlug: startSlug,
            signal: controller.signal,
            onProgress: (progress) => {
              if (!current()) return;
              uploadProgressRef.current = { kind: 'video', progress };
              if (live()) setUploadProgress({ kind: 'video', progress });
            },
          });
        } catch (err) {
          if (isMediaAlreadyRecorded(err)) {
            const seen = abortedFilesByKindRef.current.video;
            if (Array.from(seen).some((prev) => prev !== videoFile) && live()) {
              toast(t('record.mediaUpload.keptPrevious'), 'success');
            }
          } else {
            throw err;
          }
        }
        if (!current()) return;
        abortedFilesByKindRef.current.video.clear();
        uploadedKindsRef.current.add('video');
        if (live()) setUploadedKinds([...uploadedKindsRef.current]);
      }
      uploadAbortRef.current = null;
      uploadProgressRef.current = null;
      if (live()) setUploadProgress(null);
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      if (!live()) return;
      toast(t('created'), 'success');
      void navigate({ to: '/$slug/meetings/$id', params: { slug: startSlug, id: meetingId } });
    } catch (err) {
      if (!live()) return;
      if (isMeetingUploadAborted(err)) {
        if (activeKind !== null) {
          const activeFile = activeKind === 'audio' ? audioFile : videoFile;
          if (activeFile) abortedFilesByKindRef.current[activeKind].add(activeFile);
          setUploadCancelledKind(activeKind);
        }
        return;
      }
      if (isConsentMethodNotAllowed(err)) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.consentPolicy.key() });
      }
      if (activeKind !== null) {
        const activeFile = activeKind === 'audio' ? audioFile : videoFile;
        if (activeFile) abortedFilesByKindRef.current[activeKind].add(activeFile);
        setUploadFailedKind(activeKind);
      }
      setFormError(errorMessage(err));
    } finally {
      if (uploadSeqRef.current === seq) {
        uploadAbortRef.current = null;
        uploadProgressRef.current = null;
        uploadingFileRef.current = false;
      }
      if (live()) {
        setUploadProgress(null);
        setUploadingFile(false);
      }
    }
  };

  // The preview of a recording with video; it is the recorder's own stream, so it also shows when the member comes back to this screen.
  const previewRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (previewRef.current) previewRef.current.srcObject = recorder.stream;
  }, [recorder.stream, phase]);

  const healthLocale = resolveRecordingHealthLocale(locale);
  const healthCopy = RECORDING_HEALTH_COPY[healthLocale];
  const carryoverCopy = getCarryoverPrepCopy(resolveCarryoverPrepLocale(locale));
  const idlePendingCarryover = useMemo(
    () =>
      phase === 'idle'
        ? readPendingCarryoverAgenda({ orgSlug: slug, userId, agendaId: activeAgendaId, nowMs })
        : null,
    [phase, slug, userId, activeAgendaId, nowMs],
  );

  const selectedContext = meetingContextPayload(displayedContext, contextData);
  const effectivePrefill: RecordPrefill = {
    ...(prefill.title !== undefined ? { title: prefill.title } : {}),
    ...(prefill.calendarEventId !== undefined ? { calendarEventId: prefill.calendarEventId } : {}),
    ...(activeAgendaId !== undefined ? { agendaId: activeAgendaId } : {}),
    ...selectedContext,
  };

  // Bind the active recording's meetingId to its starting agendaId (via start() across route hops,
  // plus pure mount-scoped state when landing already-recording) so navigating to /record?agendaId=B while
  // meeting A is recording never offers B's staged carryover inside A.
  const [mountedRecordingAgenda, setMountedRecordingAgenda] = useState<{
    meetingId: string;
    agendaId: string | null;
  } | null>(() =>
    activeMeetingId !== null && phase !== 'idle' && !recordingAgendaByMeetingId.has(activeMeetingId)
      ? { meetingId: activeMeetingId, agendaId: effectivePrefill.agendaId ?? null }
      : null,
  );
  useEffect(() => {
    if (phase === 'idle' || activeMeetingId === null) {
      if (recordingAgendaByMeetingId.size > 0) recordingAgendaByMeetingId.clear();
      setMountedRecordingAgenda((prev) => (prev === null ? null : null));
      return;
    }
    if (!recordingAgendaByMeetingId.has(activeMeetingId)) {
      setMountedRecordingAgenda((prev) =>
        prev?.meetingId === activeMeetingId
          ? prev
          : { meetingId: activeMeetingId, agendaId: effectivePrefill.agendaId ?? null },
      );
    }
  }, [phase, activeMeetingId, effectivePrefill.agendaId]);
  const boundRecordingAgendaId =
    activeMeetingId !== null && phase !== 'idle'
      ? recordingAgendaByMeetingId.has(activeMeetingId)
        ? (recordingAgendaByMeetingId.get(activeMeetingId) ?? undefined)
        : mountedRecordingAgenda?.meetingId === activeMeetingId
          ? (mountedRecordingAgenda.agendaId ?? undefined)
          : effectivePrefill.agendaId
      : undefined;
  const { agendaId: _livePrefillAgendaId, ...restEffectivePrefill } = effectivePrefill;
  const boundRecordingPrefill: RecordPrefill =
    activeMeetingId !== null
      ? boundRecordingAgendaId !== undefined
        ? { ...restEffectivePrefill, agendaId: boundRecordingAgendaId }
        : restEffectivePrefill
      : effectivePrefill;

  const uploadAndClear = async (meta: RecordingMeta): Promise<void> => {
    if (!store || batchUploadingRef.current) return;
    setFormError(null);
    setBatchStatus(null);
    clearRecorderError();
    await uploadRecording(store, slug, meta);
    if (!unmounted.current) void refreshRecoverable();
  };

  const uploadAllRecoverable = async (): Promise<void> => {
    if (!store || batchUploadingRef.current || busyId !== null || discardingRef.current !== null) return;
    const queue = [...recoverable];
    if (queue.length === 0) return;
    const seq = ++batchSeqRef.current;
    const startSlug = slug;
    const isCurrent = () => !unmounted.current && slugRef.current === startSlug && batchSeqRef.current === seq;
    batchUploadingRef.current = true;
    setBatchUploading(true);
    setFormError(null);
    clearRecorderError();
    let uploaded = 0;
    let failed = 0;
    try {
      for (let index = 0; index < queue.length; index += 1) {
        const meta = queue[index];
        if (!meta || !isCurrent()) break;
        setBatchStatus(healthCopy.batchUploadingProgress(index + 1, queue.length));
        const ok = await uploadRecording(store, startSlug, meta, false, false, { skipNavigate: true });
        if (ok) uploaded += 1;
        else failed += 1;
      }
      if (isCurrent()) {
        await refreshRecoverable();
        if (failed === 0) {
          setBatchStatus(null);
          toast(healthCopy.batchUploadedAll(queue.length), 'success');
        } else {
          setBatchStatus(healthCopy.batchUploadedPartial(uploaded, queue.length, failed));
        }
      }
    } finally {
      if (batchSeqRef.current === seq) {
        batchUploadingRef.current = false;
        if (!unmounted.current && slugRef.current === startSlug) {
          setBatchUploading(false);
        }
      }
    }
  };

  const [discardingId, setDiscardingId] = useState<string | null>(null);
  const discardingRef = useRef<string | null>(null);
  const discard = async (meta: RecordingMeta) => {
    if (!store || discardingRef.current !== null || batchUploadingRef.current) return;
    discardingRef.current = meta.id;
    setDiscardingId(meta.id);
    setFormError(null);
    setBatchStatus(null);
    try {
      await store.remove(meta.id);
      await refreshRecoverable();
    } catch (err) {
      if (!unmounted.current) setFormError(errorMessage(err));
    } finally {
      discardingRef.current = null;
      if (!unmounted.current) setDiscardingId(null);
    }
  };

  const recording = phase === 'recording' || phase === 'paused';
  // Pressing "Bắt đầu ghi" removes the form that held the focus: it goes to the recording status, so the next Tab reaches Tạm dừng and Dừng (WCAG 2.4.3). Only when this screen was
  // showing the form and the focus was lost with it; arriving on a recording that already runs is the shell's to announce.
  const statusRef = useRef<HTMLDivElement | null>(null);
  const wasIdle = useRef(phase === 'idle');
  useEffect(() => {
    if (phase === 'idle') {
      wasIdle.current = true;
      return;
    }
    if (wasIdle.current && (document.activeElement === null || document.activeElement === document.body)) statusRef.current?.focus();
    wasIdle.current = false;
  }, [phase]);
  const readinessBlocker = getRecordingStartBlocker({
    mode,
    title,
    consentPolicy,
    consentMethod,
    consentAgreed,
    unsupported,
    hasUploadAudioFile: uploadAudioFile !== null,
    uploadingFile,
    phase,
  });
  const startDisabled = mode === 'live' ? readinessBlocker !== null : blocker !== null || unsupported || phase !== 'idle';
  const uploadDisabled =
    audioValidationError !== null ||
    (withVideo && videoValidationError !== null) ||
    (mode === 'upload' ? readinessBlocker !== null : blocker !== null || uploadAudioFile === null || uploadingFile || phase !== 'idle');
  const readinessMessage =
    readinessBlocker === null || readinessBlocker === 'busy'
      ? null
      : t(`record.readiness.${readinessBlocker}`);

  return (
    <PageCanvas>
      <PageHeader
        title={t('record.title')}
        subtitle={t('record.subtitle')}
        info={t('record.subtitleInfo')}
        actions={
          <Link to="/$slug/meetings" params={{ slug }} className={`text-sm text-muted-foreground hover:text-foreground ${PHONE_TARGET}`}>
            {t('detail.back')}
          </Link>
        }
      />
      {/* An import the member started (C1, #3173): its copied audio is claimed here too */}
      <ImportAutoClaim />

      {error && <ErrorText>{error}</ErrorText>}
      {mode === 'live' && unsupported && <ErrorText>{t('record.unsupported')}</ErrorText>}

      {recoverable.length > 0 && phase === 'idle' && (
        <Card data-testid="record-recoverable-card">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle role="heading" aria-level={2} className="text-sm font-medium">{t('record.recoverTitle')}</CardTitle>
                <Badge variant="secondary" className="tabular-nums" data-testid="record-recover-count">
                  {healthCopy.recoverableCount(recoverable.length)}
                </Badge>
              </div>
              {recoverable.length > 1 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => void uploadAllRecoverable()}
                  disabled={busyId !== null || discardingId !== null || batchUploading}
                  loading={batchUploading}
                  data-testid="record-recover-upload-all"
                >
                  {batchUploading ? healthCopy.uploadingAll : healthCopy.uploadAll}
                </Button>
              )}
            </div>
            <CardDescription>{t('record.recoverHint')}</CardDescription>
            {batchStatus !== null && (
              <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="record-recover-batch-status">
                {batchStatus}
              </p>
            )}
          </CardHeader>
          <CardContent className="space-y-2">
            {recoverable.map((meta) => (
              <div key={meta.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border p-3 text-sm">
                <div className="min-w-0 flex-1">
                  <div id={`recover-title-${meta.id}`} className="font-medium">{meta.title}</div>
                  <RecoverableRecordingSummary
                    meta={meta}
                    durationLabel={t('record.recoverLength', { length: formatClock(meta.elapsedMs) })}
                  />
                </div>
                <div className="flex gap-2">
                  <Button size="sm" className="max-md:min-h-11" aria-describedby={`recover-title-${meta.id}`} onClick={() => void uploadAndClear(meta)} disabled={busyId !== null || discardingId !== null || batchUploading} loading={busyId === meta.id}>
                    {t('record.recoverUpload')}
                  </Button>
                  <ConfirmDialog
                    render={<Button size="sm" variant="outline" className="max-md:min-h-11" aria-describedby={`recover-title-${meta.id}`} disabled={busyId !== null || discardingId !== null || batchUploading} loading={discardingId === meta.id} data-testid={`record-recover-discard-${meta.id}`} />}
                    title={t('record.discardTitle')}
                    description={t('record.discardBody')}
                    confirm={t('record.discardConfirm')}
                    destructive
                    onConfirm={() => void discard(meta)}
                  >
                    {t('record.discard')}
                  </ConfirmDialog>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {recording || phase === 'uploading' || phase === 'starting' ? (
        <div className="space-y-4">
          <Card>
            <CardContent className="space-y-4 pt-6">
              <MeetingLiveAudioWatchdog
                phase={phase}
                stream={activeAudioStream}
                showLiveMarkers={false}
                headerContent={
                  <>
                    {/* The state is announced when it changes (starting, recording, paused, uploading); the clock is not part of the live region, or it would be read every half second. */}
                    <div ref={statusRef} tabIndex={-1} className="flex items-center gap-3" role="status" aria-live="polite">
                      <span className={`inline-block size-3 rounded-full ${phase === 'recording' ? 'animate-pulse bg-destructive motion-reduce:animate-none' : 'bg-muted-foreground'}`} aria-hidden="true" />
                      <span className="text-sm font-medium">
                        {phase === 'recording' ? t('record.recording') : phase === 'paused' ? t('record.paused') : phase === 'starting' ? t('record.starting') : t('record.uploading')}
                      </span>
                    </div>
                    <span role="timer" className="font-mono text-2xl tabular-nums" aria-label={t('record.timer')}>
                      {formatClock(phase === 'starting' ? 0 : elapsed)}
                    </span>
                  </>
                }
              />
              {recorder.withVideo && <video ref={previewRef} autoPlay muted playsInline aria-label={t('record.videoPreview')} className="aspect-video w-full max-w-md rounded bg-muted" />}
              <p className="text-xs text-muted-foreground">{t('record.keepScreenOn')}</p>
              <p className="text-xs text-muted-foreground">{t('record.keepsGoing')}</p>
              {recording && (
                <>
                  <div className="flex gap-2">
                    <Button variant="outline" className={TOUCH_BUTTON} onClick={pauseOrResume}>
                      {phase === 'paused' ? t('record.resume') : t('record.pause')}
                    </Button>
                    <Button
                      variant="destructive"
                      className={TOUCH_BUTTON}
                      onClick={() => {
                        void flushScratchpadRef.current?.();
                        stop();
                      }}
                    >
                      {t('record.stop')}
                    </Button>
                  </div>
                  {typeof recorder.meetingId === 'string' && recorder.meetingId.trim() !== '' && (
                    <MeetingLiveMarkersBar />
                  )}
                </>
              )}
            </CardContent>
          </Card>
          <MeetingContextPickers
            idPrefix="record-context"
            value={displayedContext}
            onChange={setContext}
            data={contextData}
            disabled
            lockedHint={t('record.context.lockedHint')}
          />
        </div>
      ) : (
        <Card>
          <CardContent className="min-w-0 space-y-4 pt-6">
            <div role="group" aria-label={t('record.modeLabel')} className="flex flex-wrap gap-2" data-testid="record-mode-toggle">
              <Button
                type="button"
                variant={mode === 'live' ? 'default' : 'outline'}
                aria-pressed={mode === 'live'}
                className={PHONE_TARGET}
                disabled={uploadingFile || uploadMeetingCreated}
                onClick={() => {
                  setFormError(null);
                  setMode('live');
                }}
                data-testid="record-mode-live"
              >
                {t('record.modeLive')}
              </Button>
              <Button
                type="button"
                variant={mode === 'upload' ? 'default' : 'outline'}
                aria-pressed={mode === 'upload'}
                className={PHONE_TARGET}
                disabled={uploadingFile}
                onClick={() => {
                  stopMicProbeRef.current?.();
                  setFormError(null);
                  setMode('upload');
                }}
                data-testid="record-mode-upload"
              >
                {t('record.modeUpload')}
              </Button>
            </div>
            {uploadMeetingCreated && <p className="text-xs text-muted-foreground">{t('form.lockedHint')}</p>}
            {idlePendingCarryover !== null && (
              <p
                className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                data-testid="record-pending-carryover-ready"
              >
                {carryoverCopy.pendingIdleReady(idlePendingCarryover.itemCount)}
              </p>
            )}
            <div className="space-y-1">
              <Label htmlFor="record-title">{t('form.title')}</Label>
              <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  id="record-title"
                  value={title}
                  onChange={(e) => handleTitleChange(e.target.value)}
                  placeholder={t('form.titlePlaceholder')}
                  disabled={titleLocked}
                  maxLength={QUICK_TITLE_MAX_CHARS}
                  className="min-w-0 flex-1"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
                  disabled={titleLocked}
                  aria-label={t('form.quickTitleAria')}
                  onClick={handleQuickTitle}
                  data-testid="record-quick-title"
                >
                  {t('form.quickTitle')}
                </Button>
              </div>
            </div>
            {isIdleForm && !hasUrlAgenda && (upcomingEvents.length > 0 || selectedAgenda !== null) && (
              <section
                className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
                aria-labelledby="record-upcoming-heading"
                data-testid="record-upcoming-strip"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="record-upcoming-heading" className="text-xs font-semibold text-foreground">
                    {t('record.quickPick.title')}
                  </h2>
                  {selectedAgenda !== null && (
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2" data-testid="record-agenda-selected">
                      <Badge variant="secondary" className="min-w-0 max-w-full">
                        <span className="truncate">{t('record.quickPick.linked', { title: selectedAgenda.title })}</span>
                      </Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-auto px-2 py-1 text-xs max-md:min-h-11 pointer-coarse:min-h-11"
                        aria-label={t('record.quickPick.clearAria')}
                        onClick={handleClearAgenda}
                        data-testid="record-agenda-clear"
                      >
                        {t('record.quickPick.clear')}
                      </Button>
                    </div>
                  )}
                </div>
                {upcomingEvents.length > 0 && (
                  <div className="flex flex-wrap gap-2" role="group" aria-labelledby="record-upcoming-heading">
                    {upcomingEvents.map((event) => {
                      const displayTitle = event.title !== '' ? event.title : t('agenda.untitled');
                      const isSelected = selectedAgenda?.id === event.id;
                      const startText = safeEventTime(event.startsAt, locale);
                      const endText = safeEventTime(event.endsAt, locale);
                      const timeRange = startText && endText ? `${startText} - ${endText}` : startText || endText;
                      const countdown = formatRecordUpcomingCountdown(event.startsAt, event.endsAt, effectiveNowMs);
                      const countdownText =
                        countdown === 'in_progress'
                          ? t('record.countdown.inProgress')
                          : countdown === 'starting_soon'
                            ? t('record.countdown.startingSoon')
                            : countdown !== null
                              ? t('record.countdown.inMinutes', { minutes: String(countdown.minutes) })
                              : null;
                      const baseChipAria = timeRange
                        ? t('record.quickPick.chipAria', { title: displayTitle, time: timeRange })
                        : displayTitle;
                      const chipAria = countdownText !== null ? `${baseChipAria} (${countdownText})` : baseChipAria;
                      return (
                        <Button
                          key={event.id}
                          type="button"
                          variant={isSelected ? 'default' : 'outline'}
                          size="sm"
                          aria-pressed={isSelected}
                          aria-label={chipAria}
                          className="h-auto max-w-full justify-start gap-2 py-1.5 text-left max-md:min-h-11 pointer-coarse:min-h-11"
                          onClick={() => handlePickAgenda(event)}
                          data-testid={`record-agenda-chip-${event.id}`}
                        >
                          {startText !== '' && (
                            <span className="shrink-0 font-mono text-xs tabular-nums opacity-80">{startText}</span>
                          )}
                          <span className="truncate">{displayTitle}</span>
                          {countdownText !== null && (
                            <Badge
                              variant={countdown === 'in_progress' && !isSelected ? 'default' : 'secondary'}
                              className="shrink-0 text-xs"
                              data-testid={`record-agenda-countdown-${event.id}`}
                            >
                              {countdownText}
                            </Badge>
                          )}
                        </Button>
                      );
                    })}
                  </div>
                )}
              </section>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <Label htmlFor="record-lang">{t('form.language')}</Label>
                <NativeSelect id="record-lang" className="w-full min-w-0" value={language} onChange={(e) => setLanguage(e.target.value as MeetingLanguage)} disabled={uploadMeetingCreated}>
                  <NativeSelectOption value="vi">{t('form.langVi')}</NativeSelectOption>
                  <NativeSelectOption value="en">{t('form.langEn')}</NativeSelectOption>
                </NativeSelect>
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor="record-vis">{t('form.visibility')}</Label>
                <NativeSelect id="record-vis" className="w-full min-w-0" value={visibility} onChange={(e) => setVisibility(e.target.value as MeetingVisibility)} disabled={uploadMeetingCreated}>
                  <NativeSelectOption value="attendees">{t('form.visibilityAttendees')}</NativeSelectOption>
                  <NativeSelectOption value="org">{t('form.visibilityOrg')}</NativeSelectOption>
                </NativeSelect>
              </div>
            </div>
            <div className="min-w-0 space-y-2">
              <div className="min-w-0 space-y-1">
                <Label htmlFor="record-template">{t('templates.label')}</Label>
                <NativeSelect
                  id="record-template"
                  className="w-full min-w-0"
                  value={summaryTemplate}
                  onChange={(e) => {
                    const nextTemplate = e.target.value as BuiltInSummaryTemplate;
                    setSummaryTemplate(nextTemplate);
                    if (
                      liveTemplateSync.activePlaybook !== null &&
                      liveTemplateSync.activePlaybook.baseTemplate !== nextTemplate
                    ) {
                      setSelectedPlaybookId('');
                      setTickedPlaybookCues(new Set());
                    }
                  }}
                  disabled={uploadMeetingCreated}
                >
                  {MEETING_SUMMARY_TEMPLATES.map((code) => (
                    <NativeSelectOption key={code} value={code}>
                      {t(`templates.names.${code}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <MeetingRecordPlaybookPicker
                orgSlug={slug}
                userId={userId}
                selectedPlaybookId={selectedPlaybookId}
                onSelectPlaybook={handleSelectPlaybook}
                disabled={titleLocked}
              />
            </div>
            <MeetingContextPickers
              idPrefix="record-context"
              value={context}
              onChange={setContext}
              data={contextData}
              disabled={uploadingFile || uploadMeetingCreated}
            />
            {mode === 'live' ? (
              <>
                <div className="flex items-center gap-2">
                  <Checkbox id="record-video" checked={withVideo} onCheckedChange={(c) => setWithVideo(Boolean(c))} />
                  <Label htmlFor="record-video" className="cursor-pointer">{t('record.withVideo')}</Label>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <Checkbox id="record-live-notes" checked={liveNotes} onCheckedChange={(c) => setLiveNotes(Boolean(c))} />
                    <Label htmlFor="record-live-notes" className="cursor-pointer">{t('record.liveNotes')}</Label>
                  </div>
                  <p className="pl-6 text-xs text-muted-foreground">{t('record.liveNotesHint')}</p>
                </div>
                <MeetingPreRecordAudioCheck
                  slug={slug}
                  selectedDeviceId={selectedAudioDeviceId}
                  onSelectDeviceId={setSelectedAudioDeviceId}
                  disabled={titleLocked}
                  unsupported={unsupported}
                  stopProbeRef={stopMicProbeRef}
                />
              </>
            ) : (
              <>
                <div className="space-y-2">
                  <Label htmlFor="record-upload-audio">{t('record.uploadAudioFile')}</Label>
                  <MeetingMediaDropzone
                    key={`audio-${slug}`}
                    id="record-upload-audio"
                    testId="record-upload-audio"
                    kind="audio"
                    file={uploadAudioFile}
                    onFileChange={(file) => {
                      setUploadCancelledKind((cur) => (cur === 'audio' ? null : cur));
                      setUploadFailedKind((cur) => (cur === 'audio' ? null : cur));
                      setUploadAudioFile(file);
                    }}
                    onValidationErrorChange={setAudioValidationError}
                    disabled={uploadedKinds.includes('audio') || uploadingFile}
                    uploaded={uploadedKinds.includes('audio')}
                    progress={uploadProgress?.kind === 'audio' ? uploadProgress.progress : null}
                    cancelled={uploadCancelledKind === 'audio'}
                    retryable={uploadFailedKind === 'audio'}
                    onCancel={cancelUpload}
                    onRetry={() => void handleUpload()}
                    describedBy="record-upload-audio-hint"
                    resetKey={slug}
                  />
                  <p id="record-upload-audio-hint" className="text-xs text-muted-foreground">{t('record.uploadAudioHint')}</p>
                </div>
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="record-upload-keep-video"
                      checked={withVideo}
                      onCheckedChange={(c) => {
                        const checked = Boolean(c);
                        setWithVideo(checked);
                        if (!checked && !uploadedKindsRef.current.has('video')) {
                          setUploadVideoFile(null);
                          setVideoValidationError(null);
                          setUploadCancelledKind((cur) => (cur === 'video' ? null : cur));
                          setUploadFailedKind((cur) => (cur === 'video' ? null : cur));
                        }
                      }}
                      disabled={uploadMeetingCreated}
                    />
                    <Label htmlFor="record-upload-keep-video" className="cursor-pointer">{t('form.keepVideo')}</Label>
                  </div>
                  {withVideo && (
                    <div className="space-y-2 pl-6">
                      <Label htmlFor="record-upload-video">{t('form.videoFile')}</Label>
                      <MeetingMediaDropzone
                        key={`video-${slug}`}
                        id="record-upload-video"
                        kind="video"
                        file={uploadVideoFile}
                        onFileChange={(file) => {
                          setUploadCancelledKind((cur) => (cur === 'video' ? null : cur));
                          setUploadFailedKind((cur) => (cur === 'video' ? null : cur));
                          setUploadVideoFile(file);
                        }}
                        onValidationErrorChange={setVideoValidationError}
                        disabled={uploadedKinds.includes('video') || uploadingFile}
                        uploaded={uploadedKinds.includes('video')}
                        progress={uploadProgress?.kind === 'video' ? uploadProgress.progress : null}
                        cancelled={uploadCancelledKind === 'video'}
                        retryable={uploadFailedKind === 'video'}
                        onCancel={cancelUpload}
                        onRetry={() => void handleUpload()}
                        resetKey={slug}
                      />
                    </div>
                  )}
                </div>
              </>
            )}
            {strictConsent && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
                <div className="text-sm font-semibold">{t('form.consentSectionTitle')}</div>
                <p className="text-xs text-muted-foreground">{t('form.consentNotice')}</p>
                <RecordingNotice meetingLanguage={language} />
                <div className="space-y-1">
                  <Label htmlFor="record-consent-method" className="text-xs">{t('form.consentMethod')}</Label>
                  <NativeSelect id="record-consent-method" className="w-full min-w-0 max-md:min-h-11" value={effectiveConsentMethod} onChange={(e) => setConsentMethod(e.target.value as LiveConsentMethod)} required disabled={uploadMeetingCreated}>
                    <NativeSelectOption value="" disabled>{t('form.selectConsentMethod')}</NativeSelectOption>
                    <NativeSelectOption value="in_invite">{t('form.inInvite')}</NativeSelectOption>
                    <NativeSelectOption value="in_writing">{t('form.inWriting')}</NativeSelectOption>
                    <NativeSelectOption value="in_call_chat">{t('form.inCallChat')}</NativeSelectOption>
                  </NativeSelect>
                  <p className="text-xs text-muted-foreground" data-testid="consent-strict-note">{t('consentPolicy.strictNote')}</p>
                </div>
                <div className="flex max-md:min-h-11 items-start gap-2 pt-1">
                  <Checkbox id="record-consent-agreed" checked={consentAgreed} onCheckedChange={(c) => setConsentAgreed(Boolean(c))} disabled={uploadMeetingCreated} />
                  <Label htmlFor="record-consent-agreed" className="cursor-pointer text-xs font-medium leading-snug max-md:min-h-11">{t('form.consentConfirmCheckbox')}</Label>
                </div>
              </div>
            )}
            {mode === 'live' ? (
              <>
                <Button
                  onClick={() => void start()}
                  disabled={startDisabled}
                  aria-describedby={readinessMessage ? 'record-readiness-hint record-hint' : 'record-hint'}
                >
                  {t('record.start')}
                </Button>
                <p
                  id="record-readiness-hint"
                  role="status"
                  aria-live="polite"
                  className={readinessMessage ? 'text-xs text-muted-foreground' : 'sr-only'}
                  data-testid="record-readiness-hint"
                >
                  {readinessMessage ?? ''}
                </p>
                <div className="flex items-center gap-1">
                  <p id="record-hint" className="text-xs text-muted-foreground">{t('record.hint')}</p>
                  <InfoPopover label={t('record.title')} side="top" align="start">
                    {t('record.hintInfo')}
                  </InfoPopover>
                </div>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  onClick={() => void handleUpload()}
                  disabled={uploadDisabled}
                  loading={uploadingFile}
                  aria-describedby={readinessMessage ? 'record-readiness-hint record-upload-hint' : 'record-upload-hint'}
                  data-testid="record-upload-submit"
                >
                  {uploadingFile ? t('record.uploadSubmitting') : t('record.uploadSubmit')}
                </Button>
                <p
                  id="record-readiness-hint"
                  role="status"
                  aria-live="polite"
                  className={readinessMessage ? 'text-xs text-muted-foreground' : 'sr-only'}
                  data-testid="record-readiness-hint"
                >
                  {readinessMessage ?? ''}
                </p>
                <p id="record-upload-hint" className="text-xs text-muted-foreground">{t('record.uploadHint')}</p>
              </>
            )}
          </CardContent>
        </Card>
      )}
      {recording && activeMeetingId !== null && (
        <div className="space-y-4">
          <LiveScratchpad
            key={activeMeetingId}
            slug={slug}
            userId={userId}
            agendaId={boundRecordingAgendaId}
            nowMs={nowMs}
            meetingId={activeMeetingId}
            elapsedMs={elapsed}
            summaryTemplate={summaryTemplate}
            selectedPlaybookId={selectedPlaybookId}
            isServerCustomTemplate={isServerCustomTemplate}
            customTemplateName={serverCustomTemplateName}
            customTemplateHeadings={serverCustomTemplateHeadings}
            templateSync={liveTemplateSync}
            flushRef={flushScratchpadRef}
          />
          <MeetingRecordPlaybookChecklist
            key={`playbook-checklist-${activeMeetingId}`}
            orgSlug={slug}
            userId={userId}
            meetingTitle={cleanedTitle}
            selectedPlaybookId={selectedPlaybookId}
            onSelectPlaybookId={(nextId) => {
              const empty = new Set<number>();
              setSelectedPlaybookId(nextId);
              setTickedPlaybookCues(empty);
              setLiveRecordingPlaybookState(
                slug,
                userId,
                activeMeetingId,
                nextId === '' ? null : { playbookId: nextId, tickedCues: empty },
              );
            }}
            tickedCues={tickedPlaybookCues}
            onToggleCue={handleTogglePlaybookCue}
          />
          {recorder.liveNotes === true && (
            <MeetingLive meetingId={activeMeetingId} liveNotes={true} isRecorder={true} />
          )}
          <MeetingLiveAsk
            meetingId={activeMeetingId}
            liveNotes={recorder.liveNotes === true}
            onBeforeAsk={() => flushScratchpadRef.current?.() ?? Promise.resolve(true)}
          />
          <RecordPrepContext slug={slug} meetingId={activeMeetingId} prefill={boundRecordingPrefill} />
        </div>
      )}
    </PageCanvas>
  );
}
