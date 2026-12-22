// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Quick Capture sheet/view for private to-dos, private notes, and Voice-to-Task/Note
// capture (issues #10091, #11748). Persists private drafts to the encrypted device offline queue,
// supports native OS keyboard dictation + feature-detected Web Speech, offline VI/EN heuristic
// parsing, optional on-demand metered @Vy structuring (zero auto-spend on mount), and explicit
// human-confirmed creation with >=48px touch targets.

import { useEffect, useMemo, useRef, useState } from 'react';
import { Clipboard, ScrollView, Text, TextInput, View } from 'react-native';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  DangerButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { CachedTodoPriority } from './cache.ts';
import {
  computeQuickRescheduleDates,
  validateQuickCaptureDraft,
  type QuickCaptureValidationError,
} from './model.ts';
import type { OfflineCaptureKind, QueuedTeamworkCaptureItem } from './offline-queue.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import {
  VOICE_CHECKLIST_ITEM_MAX,
  VOICE_CHECKLIST_MAX,
  VOICE_TITLE_MAX,
  VOICE_TRANSCRIPT_MAX,
  computeVoiceDraftSignature,
  createWebSpeechSession,
  formatBodyWithChecklist,
  isWebSpeechRecognitionSupported,
  parseVoiceCaptureTranscript,
  projectPriorityToTodoPriority,
  readClipboardText,
  todoPriorityToProjectPriority,
  validateVoiceCaptureDraft,
  voiceAiStateHintKey,
  voiceSpeechLocaleFor,
  type VoiceCaptureConfirmDraft,
  type VoiceCaptureContextApiResult,
  type VoiceCaptureProjectPriority,
  type VoiceCaptureSpeechLocale,
  type VoiceCaptureSpeechState,
  type VoiceCaptureStructureApiResult,
  type VoiceCaptureTarget,
  type VoiceCaptureValidationResult,
  type WebSpeechSession,
} from './voice-capture-model.ts';

export interface QuickCaptureSubmitDraft {
  kind: OfflineCaptureKind;
  title: string;
  body: string;
  dueOn: string | null;
  priority: CachedTodoPriority;
}

export interface VoiceStructureRequestInput {
  transcript: string;
  locale: 'vi' | 'en';
  preferredTarget: VoiceCaptureTarget;
  preferredProjectId: string | null;
  preferredListId: string | null;
}

export interface QuickCaptureSheetProps {
  locale: Locale;
  todayIso: string;
  scopeKey?: string;
  defaultKind?: OfflineCaptureKind;
  items: readonly QueuedTeamworkCaptureItem[];
  canSaveOffline: boolean;
  isOfflineOrReadOnly: boolean;
  submitting: boolean;
  syncingQueue: boolean;
  feedback: TeamworkFeedbackBanner | null;
  showCloseButton?: boolean;
  voiceContext?: VoiceCaptureContextApiResult | null;
  voiceContextLoading?: boolean;
  voiceAiStructuring?: boolean;
  voiceAiResult?: VoiceCaptureStructureApiResult | null;
  voiceAiError?: string | null;
  voicePendingRetrySignatures?: ReadonlySet<string> | null;
  onClose?: () => void;
  onSubmit: (draft: QuickCaptureSubmitDraft) => Promise<boolean>;
  onStructureVoice?: (input: VoiceStructureRequestInput) => void;
  onSubmitVoiceProjectTask?: (draft: VoiceCaptureConfirmDraft) => Promise<boolean>;
  onSubmitVoiceOnlineTodo?: (draft: VoiceCaptureConfirmDraft) => Promise<boolean>;
  onResetVoiceAi?: () => void;
  onClearVoicePendingRetry?: () => void;
  onSyncNow: () => void;
  onRetryItem: (itemId: string) => void;
  onRemoveItem: (itemId: string) => void;
}

type CaptureMode = 'form' | 'voice';
type DueDatePreset = 'none' | 'today' | 'tomorrow' | 'nextMonday';
type VoiceDirtyField =
  | 'target'
  | 'project'
  | 'list'
  | 'title'
  | 'description'
  | 'dueOn'
  | 'dueTime'
  | 'priority'
  | 'checklist';

function formatValidationError(error: QuickCaptureValidationError): string {
  switch (error.reason) {
    case 'empty_title':
      return t('teamwork.capture.validation.emptyTitle');
    case 'title_too_long':
      return t('teamwork.capture.validation.titleTooLong', { max: String(error.max ?? 200) });
    case 'body_too_long':
      return t('teamwork.capture.validation.bodyTooLong', { max: String(error.max ?? 4000) });
    case 'control_chars':
      return t('teamwork.capture.validation.controlChars');
  }
}

function formatVoiceValidationError(
  error: Extract<VoiceCaptureValidationResult, { ok: false }>,
): string {
  switch (error.reason) {
    case 'empty_title':
      return t('teamwork.capture.validation.emptyTitle');
    case 'title_too_long':
      return t('teamwork.capture.validation.titleTooLong', {
        max: String(error.max ?? VOICE_TITLE_MAX),
      });
    case 'body_too_long':
      return t('teamwork.capture.validation.bodyTooLong', { max: String(error.max ?? 4000) });
    case 'control_chars':
      return t('teamwork.capture.validation.controlChars');
    case 'project_required':
      return t('teamwork.voice.validation.projectRequired');
    case 'invalid_due_date':
      return t('teamwork.voice.validation.invalidDueDate');
    case 'invalid_due_time':
      return t('teamwork.voice.validation.invalidDueTime');
    case 'checklist_too_long':
      return t('teamwork.voice.validation.checklistTooLong', {
        max: String(error.max ?? VOICE_CHECKLIST_ITEM_MAX),
      });
    case 'checklist_max_steps':
      return t('teamwork.voice.validation.checklistMaxSteps', {
        max: String(error.max ?? VOICE_CHECKLIST_MAX),
      });
  }
}

function resolveSpeechStatusText(state: VoiceCaptureSpeechState): string | null {
  switch (state) {
    case 'listening':
      return t('teamwork.voice.speechListening');
    case 'permission_denied':
      return t('teamwork.voice.speechPermissionDenied');
    case 'no_speech':
      return t('teamwork.voice.speechNoSpeech');
    case 'network':
      return t('teamwork.voice.speechNetwork');
    case 'error':
      return t('teamwork.voice.speechError');
    default:
      return null;
  }
}

export function QuickCaptureSheet(props: QuickCaptureSheetProps) {
  const {
    locale,
    todayIso,
    scopeKey = '',
    defaultKind = 'todo',
    items,
    canSaveOffline,
    isOfflineOrReadOnly,
    submitting,
    syncingQueue,
    feedback,
    showCloseButton = false,
    voiceContext = null,
    voiceContextLoading = false,
    voiceAiStructuring = false,
    voiceAiResult = null,
    voiceAiError = null,
    voicePendingRetrySignatures = null,
    onClose,
    onSubmit,
    onStructureVoice,
    onSubmitVoiceProjectTask,
    onSubmitVoiceOnlineTodo,
    onResetVoiceAi,
    onClearVoicePendingRetry,
    onSyncNow,
    onRetryItem,
    onRemoveItem,
  } = props;
  const palette = usePalette();
  const quickDates = useMemo(() => computeQuickRescheduleDates(todayIso), [todayIso]);

  const [mode, setMode] = useState<CaptureMode>('form');

  // Classic quick-form state
  const [kind, setKind] = useState<OfflineCaptureKind>(defaultKind);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [duePreset, setDuePreset] = useState<DueDatePreset>('today');
  const [priority, setPriority] = useState<CachedTodoPriority>(4);
  const [validationError, setValidationError] = useState<string | null>(null);

  // Voice / Transcript capture state
  const webSpeechAvailable = useMemo(() => isWebSpeechRecognitionSupported(), []);
  const [speechLang, setSpeechLang] = useState<VoiceCaptureSpeechLocale>(() =>
    voiceSpeechLocaleFor(locale),
  );
  const [speechState, setSpeechState] = useState<VoiceCaptureSpeechState>(() =>
    webSpeechAvailable ? 'idle' : 'unsupported',
  );
  const [transcript, setTranscript] = useState('');
  const [voiceTarget, setVoiceTarget] = useState<VoiceCaptureTarget>(defaultKind);
  const [voiceProjectId, setVoiceProjectId] = useState<string>('');
  const [voiceListId, setVoiceListId] = useState<string>('');
  const [voiceTitle, setVoiceTitle] = useState('');
  const [voiceDescription, setVoiceDescription] = useState('');
  const [voiceDueOn, setVoiceDueOn] = useState('');
  const [voiceDueTime, setVoiceDueTime] = useState('');
  const [voiceTodoPriority, setVoiceTodoPriority] = useState<CachedTodoPriority>(4);
  const [voiceProjectPriority, setVoiceProjectPriority] =
    useState<VoiceCaptureProjectPriority>('none');
  const [voiceChecklist, setVoiceChecklist] = useState<string[]>([]);
  const [newStepText, setNewStepText] = useState('');
  const [voiceValidationError, setVoiceValidationError] = useState<string | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [localParsedNotice, setLocalParsedNotice] = useState<'offline' | 'note_local' | null>(null);

  const dirtyFieldsRef = useRef<Set<VoiceDirtyField>>(new Set());
  const speechSessionRef = useRef<WebSpeechSession | null>(null);
  const lastAppliedAiRef = useRef<VoiceCaptureStructureApiResult | null>(null);
  const contextHydratedRef = useRef(false);
  const transcriptRef = useRef(transcript);
  transcriptRef.current = transcript;
  const voiceAiResultRef = useRef(voiceAiResult);
  voiceAiResultRef.current = voiceAiResult;
  const prevScopeKeyRef = useRef(scopeKey);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const mountedRef = useRef(true);
  const onResetVoiceAiRef = useRef(onResetVoiceAi);
  onResetVoiceAiRef.current = onResetVoiceAi;
  const onClearVoicePendingRetryRef = useRef(onClearVoicePendingRetry);
  onClearVoicePendingRetryRef.current = onClearVoicePendingRetry;

  const voiceLocale: 'vi' | 'en' = speechLang === 'en-US' ? 'en' : 'vi';
  const writableProjects = voiceContext?.projects ?? [];
  const personalLists = voiceContext?.lists ?? [];
  const canCreateTodo = voiceContext ? voiceContext.canCreateTodo : true;
  const canCreateNote = voiceContext ? voiceContext.notesEnabled : true;
  const canCreateProjectTask =
    Boolean(voiceContext?.canCreateProjectTask) && writableProjects.length > 0;

  const resolvedDueOn =
    duePreset === 'none'
      ? null
      : duePreset === 'today'
        ? quickDates.today
        : duePreset === 'tomorrow'
          ? quickDates.tomorrow
          : quickDates.nextMonday;

  useEffect(() => {
    setKind(defaultKind);
  }, [defaultKind]);

  // Reset voice draft completely on org/user scope change so no cross-org text can leak.
  useEffect(() => {
    if (prevScopeKeyRef.current === scopeKey) return;
    prevScopeKeyRef.current = scopeKey;
    speechSessionRef.current?.dispose();
    speechSessionRef.current = null;
    dirtyFieldsRef.current.clear();
    lastAppliedAiRef.current = null;
    contextHydratedRef.current = false;
    setSpeechState(webSpeechAvailable ? 'idle' : 'unsupported');
    setTranscript('');
    setVoiceTarget(defaultKind);
    setVoiceProjectId('');
    setVoiceListId('');
    setVoiceTitle('');
    setVoiceDescription('');
    setVoiceDueOn('');
    setVoiceDueTime('');
    setVoiceTodoPriority(4);
    setVoiceProjectPriority('none');
    setVoiceChecklist([]);
    setNewStepText('');
    setVoiceValidationError(null);
    setClipboardNotice(null);
    setLocalParsedNotice(null);
    onResetVoiceAi?.();
    onClearVoicePendingRetry?.();
  }, [scopeKey, defaultKind, webSpeechAvailable, onResetVoiceAi, onClearVoicePendingRetry]);

  // Dispose any active Web Speech recognition on unmount or mode exit.
  useEffect(() => {
    if (mode !== 'voice') {
      speechSessionRef.current?.dispose();
      speechSessionRef.current = null;
      if (webSpeechAvailable) setSpeechState('idle');
    }
  }, [mode, webSpeechAvailable]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      speechSessionRef.current?.dispose();
      speechSessionRef.current = null;
      onResetVoiceAiRef.current?.();
      onClearVoicePendingRetryRef.current?.();
    };
  }, []);

  // Apply structured @Vy result (ONLY when source === 'ai' and target is not 'note';
  // server voiceCapture.structure has no note target and strips dates/contacts).
  useEffect(() => {
    if (!voiceAiResult) {
      lastAppliedAiRef.current = null;
      return;
    }
    if (voiceAiResult === lastAppliedAiRef.current) return;
    lastAppliedAiRef.current = voiceAiResult;
    if (voiceAiResult.source !== 'ai' || voiceTarget === 'note') return;

    const draft = voiceAiResult.draft;
    const dirty = dirtyFieldsRef.current;
    const contextProjectIds = voiceContext
      ? new Set(voiceContext.projects.map((p) => p.id))
      : null;
    const contextListIds = voiceContext ? new Set(voiceContext.lists.map((l) => l.id)) : null;
    const validProjectIds = new Set(
      voiceAiResult.projects
        .map((p) => p.id)
        .filter((id) => !contextProjectIds || contextProjectIds.has(id)),
    );
    const validListIds = new Set(
      voiceAiResult.lists
        .map((l) => l.id)
        .filter((id) => !contextListIds || contextListIds.has(id)),
    );

    let effectiveTarget: VoiceCaptureTarget = voiceTarget;
    if (!dirty.has('target')) {
      const nextTarget: VoiceCaptureTarget =
        draft.target === 'project_task' &&
        voiceAiResult.canCreateProjectTask &&
        validProjectIds.size > 0
          ? 'project_task'
          : draft.target === 'todo' && voiceAiResult.canCreateTodo
            ? 'todo'
            : voiceTarget;
      effectiveTarget = nextTarget;
      setVoiceTarget(nextTarget);
    }
    if (
      !dirty.has('project') &&
      effectiveTarget === 'project_task' &&
      draft.target === 'project_task'
    ) {
      if (draft.projectId && validProjectIds.has(draft.projectId)) {
        setVoiceProjectId(draft.projectId);
      } else if (draft.projectId === null) {
        setVoiceProjectId('');
      }
    }
    if (!dirty.has('list') && effectiveTarget === 'todo' && draft.target === 'todo') {
      if (draft.listId && validListIds.has(draft.listId)) {
        setVoiceListId(draft.listId);
      } else if (draft.listId === null) {
        setVoiceListId('');
      }
    }
    if (!dirty.has('title') && draft.title.trim().length > 0) {
      setVoiceTitle(draft.title.trim());
    }
    if (!dirty.has('description') && draft.description.trim().length > 0) {
      setVoiceDescription(draft.description.trim());
    }
    const nextDueOn = !dirty.has('dueOn') ? (draft.dueOn ?? '') : voiceDueOn;
    if (!dirty.has('dueOn')) {
      setVoiceDueOn(nextDueOn);
    }
    if (!dirty.has('dueTime')) {
      setVoiceDueTime(nextDueOn.trim() ? (draft.dueTime ?? '') : '');
    }
    if (!dirty.has('priority')) {
      setVoiceTodoPriority(draft.todoPriority);
      setVoiceProjectPriority(draft.projectPriority);
    }
    if (!dirty.has('checklist')) {
      setVoiceChecklist(draft.checklist);
    }
  }, [voiceAiResult, voiceTarget, voiceContext, voiceDueOn]);

  // Re-run local parse once when voiceContext first arrives so project/list cues typed
  // while context was still loading are resolved without overwriting dirty fields.
  useEffect(() => {
    if (!voiceContext) {
      contextHydratedRef.current = false;
      return;
    }
    if (!contextHydratedRef.current) {
      contextHydratedRef.current = true;
      if (transcriptRef.current.trim().length > 0 && !voiceAiResultRef.current) {
        applyOfflineParseRef.current(transcriptRef.current);
      }
    }
  }, [voiceContext]);

  // Reconcile disallowed targets and stale project/list IDs whenever voiceContext updates.
  useEffect(() => {
    if (!voiceContext) return;
    if (voiceProjectId && !voiceContext.projects.some((p) => p.id === voiceProjectId)) {
      setVoiceProjectId('');
    }
    if (voiceListId && !voiceContext.lists.some((l) => l.id === voiceListId)) {
      setVoiceListId('');
    }
    const projectAllowed =
      voiceContext.canCreateProjectTask && voiceContext.projects.length > 0 && !isOfflineOrReadOnly;
    if (voiceTarget === 'todo' && !voiceContext.canCreateTodo) {
      if (projectAllowed) setVoiceTarget('project_task');
      else if (voiceContext.notesEnabled) setVoiceTarget('note');
    } else if (voiceTarget === 'note' && !voiceContext.notesEnabled) {
      if (voiceContext.canCreateTodo) setVoiceTarget('todo');
      else if (projectAllowed) setVoiceTarget('project_task');
    } else if (
      voiceTarget === 'project_task' &&
      (!voiceContext.canCreateProjectTask || voiceContext.projects.length === 0)
    ) {
      if (voiceContext.canCreateTodo) setVoiceTarget('todo');
      else if (voiceContext.notesEnabled) setVoiceTarget('note');
    }
    if (
      voiceTarget === 'project_task' &&
      !voiceProjectId &&
      voiceContext.projects.length === 1 &&
      voiceContext.projects[0]
    ) {
      setVoiceProjectId(voiceContext.projects[0].id);
    }
  }, [voiceContext, voiceTarget, voiceProjectId, voiceListId, isOfflineOrReadOnly]);

  function markDirty(field: VoiceDirtyField) {
    dirtyFieldsRef.current.add(field);
  }

  function applyOfflineParse(
    nextRawTranscript: string,
    options?: {
      forceOverwrite?: boolean;
      localeOverride?: 'vi' | 'en';
      targetOverride?: VoiceCaptureTarget;
    },
  ): { target: VoiceCaptureTarget; projectId: string; listId: string } {
    const dirty = dirtyFieldsRef.current;
    const force = options?.forceOverwrite === true;
    const forcedTarget: VoiceCaptureTarget | undefined =
      options?.targetOverride ?? (!force && dirty.has('target') ? voiceTarget : undefined);

    const parsed = parseVoiceCaptureTranscript(nextRawTranscript, {
      todayIso,
      locale: options?.localeOverride ?? voiceLocale,
      projects: writableProjects,
      lists: personalLists,
      defaultTarget: defaultKind,
      forcedTarget,
      canCreateProjectTask: canCreateProjectTask && !isOfflineOrReadOnly,
    });

    let resolvedTarget: VoiceCaptureTarget = forcedTarget ?? voiceTarget;
    let resolvedProjectId = voiceProjectId;
    let resolvedListId = voiceListId;

    if (!forcedTarget && (force || !dirty.has('target'))) {
      if (parsed.suggestedTarget === 'note' && canCreateNote) {
        resolvedTarget = 'note';
      } else if (
        parsed.suggestedTarget === 'project_task' &&
        canCreateProjectTask &&
        !isOfflineOrReadOnly
      ) {
        resolvedTarget = 'project_task';
      } else if (canCreateTodo) {
        resolvedTarget = 'todo';
      } else if (canCreateProjectTask && !isOfflineOrReadOnly) {
        resolvedTarget = 'project_task';
      } else if (canCreateNote) {
        resolvedTarget = 'note';
      }
      setVoiceTarget(resolvedTarget);
    }
    if (force || !dirty.has('project')) {
      resolvedProjectId = parsed.matchedProjectId ?? '';
      setVoiceProjectId(resolvedProjectId);
    }
    if (force || !dirty.has('list')) {
      resolvedListId = parsed.matchedListId ?? '';
      setVoiceListId(resolvedListId);
    }
    if (force || !dirty.has('title')) {
      setVoiceTitle(parsed.title);
    }
    if (force || !dirty.has('description')) {
      setVoiceDescription(parsed.description);
    }
    const nextDueOn = force || !dirty.has('dueOn') ? (parsed.dueOn ?? '') : voiceDueOn;
    if (force || !dirty.has('dueOn')) {
      setVoiceDueOn(nextDueOn);
    }
    if (force || !dirty.has('dueTime')) {
      setVoiceDueTime(nextDueOn.trim() ? (parsed.dueTime ?? '') : '');
    }
    if (force || !dirty.has('priority')) {
      setVoiceTodoPriority(parsed.todoPriority);
      setVoiceProjectPriority(parsed.projectPriority);
    }
    if (force || !dirty.has('checklist')) {
      setVoiceChecklist(parsed.checklist);
    }

    return {
      target: resolvedTarget,
      projectId: resolvedProjectId,
      listId: resolvedListId,
    };
  }

  const applyOfflineParseRef = useRef(applyOfflineParse);
  applyOfflineParseRef.current = applyOfflineParse;

  function handleTranscriptChange(raw: string) {
    const clipped = raw.slice(0, VOICE_TRANSCRIPT_MAX);
    setTranscript(clipped);
    setVoiceValidationError(null);
    setClipboardNotice(null);
    setLocalParsedNotice(null);
    onResetVoiceAi?.();
    applyOfflineParse(clipped);
  }

  function handleClearVoice() {
    speechSessionRef.current?.abort();
    if (webSpeechAvailable) setSpeechState('idle');
    dirtyFieldsRef.current.clear();
    lastAppliedAiRef.current = null;
    setTranscript('');
    setVoiceTarget(defaultKind);
    setVoiceProjectId('');
    setVoiceListId('');
    setVoiceTitle('');
    setVoiceDescription('');
    setVoiceDueOn('');
    setVoiceDueTime('');
    setVoiceTodoPriority(4);
    setVoiceProjectPriority('none');
    setVoiceChecklist([]);
    setNewStepText('');
    setVoiceValidationError(null);
    setClipboardNotice(null);
    setLocalParsedNotice(null);
    onResetVoiceAi?.();
    onClearVoicePendingRetry?.();
  }

  async function handlePasteTranscript() {
    if (speechState === 'starting' || speechState === 'listening') return;
    setClipboardNotice(null);
    setVoiceValidationError(null);
    const pasteScope = scopeKeyRef.current;
    const pasted = await readClipboardText({
      getClipboardString:
        typeof Clipboard?.getString === 'function' ? () => Clipboard.getString() : undefined,
    });
    if (!mountedRef.current || scopeKeyRef.current !== pasteScope) return;
    if (!pasted) {
      setClipboardNotice(t('teamwork.voice.pasteEmpty'));
      return;
    }
    const clipped = pasted.slice(0, VOICE_TRANSCRIPT_MAX);
    dirtyFieldsRef.current.clear();
    setTranscript(clipped);
    setLocalParsedNotice(null);
    onResetVoiceAiRef.current?.();
    applyOfflineParseRef.current(clipped, { forceOverwrite: true });
  }

  function handleToggleWebSpeech() {
    setVoiceValidationError(null);
    setClipboardNotice(null);
    if (speechState === 'starting') {
      speechSessionRef.current?.abort();
      setSpeechState('idle');
      return;
    }
    if (speechState === 'listening') {
      speechSessionRef.current?.stop();
      return;
    }
    if (!webSpeechAvailable) {
      setSpeechState('unsupported');
      return;
    }
    speechSessionRef.current?.dispose();
    const speechSession = createWebSpeechSession({
      lang: speechLang,
      initialTranscript: transcript,
      onStateChange: (nextState) => {
        setSpeechState(nextState);
      },
      onTranscript: ({ combinedTranscript }) => {
        const clipped = combinedTranscript.slice(0, VOICE_TRANSCRIPT_MAX);
        setTranscript(clipped);
        setLocalParsedNotice(null);
        onResetVoiceAiRef.current?.();
        applyOfflineParseRef.current(clipped);
      },
    });
    speechSessionRef.current = speechSession;
    setSpeechState('starting');
    if (!speechSession.start(transcript)) {
      setSpeechState((prev) => (prev === 'starting' ? 'idle' : prev));
    }
  }

  function handleStructureTap() {
    setVoiceValidationError(null);
    setClipboardNotice(null);
    const trimmed = transcript.trim();
    if (!trimmed) {
      setVoiceValidationError(t('teamwork.voice.validation.emptyTranscript'));
      return;
    }
    // Server @Vy voiceCapture.structure only targets tasks/to-dos and strips dates/contacts;
    // keep private notes strictly on the local parser so dictated text is never lost.
    if (isOfflineOrReadOnly || !onStructureVoice) {
      lastAppliedAiRef.current = null;
      onResetVoiceAi?.();
      applyOfflineParse(trimmed);
      setLocalParsedNotice('offline');
      return;
    }
    // Preserve manual edits (dirty fields) and fill only untouched fields synchronously.
    const resolved = applyOfflineParse(trimmed);
    if (resolved.target === 'note') {
      lastAppliedAiRef.current = null;
      onResetVoiceAi?.();
      setLocalParsedNotice('note_local');
      return;
    }
    setLocalParsedNotice(null);
    onStructureVoice({
      transcript: trimmed,
      locale: voiceLocale,
      preferredTarget: resolved.target,
      preferredProjectId: resolved.target === 'project_task' ? resolved.projectId || null : null,
      preferredListId: resolved.target === 'todo' ? resolved.listId || null : null,
    });
  }

  function handleAddChecklistStep() {
    const trimmed = newStepText.trim().slice(0, VOICE_CHECKLIST_ITEM_MAX);
    if (!trimmed || voiceChecklist.length >= VOICE_CHECKLIST_MAX) return;
    markDirty('checklist');
    setVoiceChecklist((prev) => [...prev, trimmed]);
    setNewStepText('');
    setVoiceValidationError(null);
  }

  function handleUpdateChecklistStep(index: number, value: string) {
    markDirty('checklist');
    const clipped = value.slice(0, VOICE_CHECKLIST_ITEM_MAX);
    setVoiceChecklist((prev) => prev.map((step, i) => (i === index ? clipped : step)));
  }

  function handleRemoveChecklistStep(index: number) {
    markDirty('checklist');
    setVoiceChecklist((prev) => prev.filter((_, i) => i !== index));
  }

  async function handleSubmit() {
    setValidationError(null);
    if (!canSaveOffline) {
      setValidationError(t('teamwork.capture.syncScopeRequired'));
      return;
    }
    const validated = validateQuickCaptureDraft({
      kind,
      title,
      body,
      dueOn: kind === 'todo' ? resolvedDueOn : null,
      priority,
    });
    if (!validated.ok) {
      setValidationError(formatValidationError(validated));
      return;
    }
    const saved = await onSubmit({
      kind: validated.kind,
      title: validated.title,
      body: validated.body,
      dueOn: validated.dueOn,
      priority: validated.priority,
    });
    if (saved) {
      setTitle('');
      setBody('');
      if (validated.kind === 'todo') {
        setDuePreset('today');
        setPriority(4);
      }
    }
  }

  async function handleConfirmVoiceSave() {
    setVoiceValidationError(null);
    if (speechState === 'starting') {
      speechSessionRef.current?.abort();
      setSpeechState('idle');
    } else if (speechState === 'listening') {
      speechSessionRef.current?.stop();
    }

    const pendingStep = newStepText.trim();
    const effectiveChecklist =
      pendingStep.length > 0 ? [...voiceChecklist, pendingStep] : voiceChecklist;

    if (voiceTarget === 'project_task') {
      if (isOfflineOrReadOnly) {
        setVoiceValidationError(t('teamwork.voice.feedback.projectTaskOffline'));
        return;
      }
      const validated = validateVoiceCaptureDraft(
        {
          target: 'project_task',
          title: voiceTitle,
          description: voiceDescription,
          dueOn: voiceDueOn.trim() || null,
          dueTime: voiceDueTime.trim() || null,
          todoPriority: voiceTodoPriority,
          projectPriority: voiceProjectPriority,
          projectId: voiceProjectId || null,
          listId: null,
          checklist: effectiveChecklist,
        },
        { requireProjectSelection: true },
      );
      if (!validated.ok) {
        setVoiceValidationError(formatVoiceValidationError(validated));
        return;
      }
      if (!onSubmitVoiceProjectTask) {
        setVoiceValidationError(t('teamwork.voice.feedback.projectTaskFailed'));
        return;
      }
      const saved = await onSubmitVoiceProjectTask(validated.draft);
      if (saved) {
        handleClearVoice();
      }
      return;
    }

    const willUseOnlineTodo =
      voiceTarget === 'todo' &&
      !isOfflineOrReadOnly &&
      Boolean(onSubmitVoiceOnlineTodo) &&
      (voiceListId.trim().length > 0 ||
        effectiveChecklist.some((s) => s.trim().length > 0) ||
        (voiceDueOn.trim().length > 0 && voiceDueTime.trim().length > 0));

    const validated = validateVoiceCaptureDraft(
      {
        target: voiceTarget,
        title: voiceTitle,
        description: voiceDescription,
        dueOn: voiceTarget === 'todo' ? voiceDueOn.trim() || null : null,
        dueTime: voiceTarget === 'todo' ? voiceDueTime.trim() || null : null,
        todoPriority: voiceTodoPriority,
        projectPriority: voiceProjectPriority,
        projectId: null,
        listId: voiceTarget === 'todo' ? voiceListId || null : null,
        checklist: effectiveChecklist,
      },
      {
        checkCombinedBody: !willUseOnlineTodo,
        offlineDueTime:
          voiceTarget === 'todo' && !willUseOnlineTodo && voiceDueOn.trim().length > 0
            ? voiceDueTime.trim() || null
            : null,
      },
    );
    if (!validated.ok) {
      setVoiceValidationError(formatVoiceValidationError(validated));
      return;
    }

    const cleanDraft = validated.draft;
    const matchesPendingRetry = Boolean(
      voicePendingRetrySignatures?.has(computeVoiceDraftSignature(scopeKey, cleanDraft)),
    );
    if (
      cleanDraft.target === 'todo' &&
      onSubmitVoiceOnlineTodo &&
      (matchesPendingRetry ||
        (!isOfflineOrReadOnly &&
          (cleanDraft.listId !== null ||
            cleanDraft.checklist.length > 0 ||
            cleanDraft.dueTime !== null)))
    ) {
      const savedOnline = await onSubmitVoiceOnlineTodo(cleanDraft);
      if (savedOnline) {
        handleClearVoice();
      }
      return;
    }

    if (!canSaveOffline) {
      setVoiceValidationError(t('teamwork.capture.syncScopeRequired'));
      return;
    }

    const bodyWithSteps = formatBodyWithChecklist(cleanDraft.description, cleanDraft.checklist, {
      offlineDueTime: cleanDraft.target === 'todo' ? cleanDraft.dueTime : null,
    });
    const savedOfflineOrSynced = await onSubmit({
      kind: cleanDraft.target === 'note' ? 'note' : 'todo',
      title: cleanDraft.title,
      body: bodyWithSteps,
      dueOn: cleanDraft.target === 'todo' ? cleanDraft.dueOn : null,
      priority: cleanDraft.todoPriority,
    });
    if (savedOfflineOrSynced) {
      handleClearVoice();
    }
  }

  const aiHintKey = voiceAiResult ? voiceAiStateHintKey(voiceAiResult.aiState) : null;
  const speechStatusText = resolveSpeechStatusText(speechState);
  const speechBusy = speechState === 'starting' || speechState === 'listening';
  const voiceTodoUsesOnlineRpc =
    voiceTarget === 'todo' &&
    !isOfflineOrReadOnly &&
    Boolean(onSubmitVoiceOnlineTodo) &&
    (voiceListId.trim().length > 0 ||
      voiceChecklist.some((s) => s.trim().length > 0) ||
      newStepText.trim().length > 0 ||
      (voiceDueOn.trim().length > 0 && voiceDueTime.trim().length > 0));
  const voiceNeedsOfflineScope =
    !canSaveOffline &&
    (voiceTarget === 'note' || (voiceTarget === 'todo' && !voiceTodoUsesOnlineRpc));
  const voiceConfirmDisabled =
    submitting ||
    voiceAiStructuring ||
    speechBusy ||
    (voiceTarget === 'project_task'
      ? isOfflineOrReadOnly || !canCreateProjectTask || writableProjects.length === 0
      : voiceTarget === 'note'
        ? !canCreateNote || !canSaveOffline
        : !canCreateTodo || voiceNeedsOfflineScope);

  return (
    <ScrollView
      style={styles.scrollContainer}
      contentContainerStyle={styles.scrollContent}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.row}>
        <SectionHeading>{t('teamwork.capture.title')}</SectionHeading>
        {showCloseButton && onClose ? (
          <SecondaryButton label={t('teamwork.capture.closeSheet')} onPress={onClose} />
        ) : null}
      </View>

      <Body tone="muted">{t('teamwork.capture.subtitle')}</Body>

      <View style={styles.actionsRow}>
        <ChoiceChip
          label={t('teamwork.voice.modeForm')}
          accessibilityRole="tab"
          accessibilityLabel={t('teamwork.voice.modeFormA11y')}
          selected={mode === 'form'}
          disabled={submitting}
          onPress={() => setMode('form')}
        />
        <ChoiceChip
          label={t('teamwork.voice.modeVoice')}
          accessibilityRole="tab"
          accessibilityLabel={t('teamwork.voice.modeVoiceA11y')}
          selected={mode === 'voice'}
          disabled={submitting}
          onPress={() => setMode('voice')}
        />
      </View>

      {(!canSaveOffline && mode === 'form') || (mode === 'voice' && voiceNeedsOfflineScope) ? (
        <Banner tone="warn">
          <Body tone="warning">{t('teamwork.capture.syncScopeRequired')}</Body>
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

      {mode === 'form' ? (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('teamwork.capture.kindTodo')}
              selected={kind === 'todo'}
              disabled={submitting}
              onPress={() => {
                setKind('todo');
                setValidationError(null);
              }}
            />
            <ChoiceChip
              label={t('teamwork.capture.kindNote')}
              selected={kind === 'note'}
              disabled={submitting}
              onPress={() => {
                setKind('note');
                setValidationError(null);
              }}
            />
          </View>

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('teamwork.capture.titleLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.capture.titleLabel')}
            value={title}
            onChangeText={(value) => {
              setTitle(value);
              if (validationError) setValidationError(null);
            }}
            placeholder={
              kind === 'todo'
                ? t('teamwork.capture.titlePlaceholderTodo')
                : t('teamwork.capture.titlePlaceholderNote')
            }
            placeholderTextColor={palette.muted}
            editable={!submitting}
            returnKeyType="done"
            style={[
              styles.input,
              {
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {kind === 'todo'
              ? t('teamwork.capture.bodyLabelTodo')
              : t('teamwork.capture.bodyLabelNote')}
          </Text>
          <TextInput
            accessibilityLabel={
              kind === 'todo'
                ? t('teamwork.capture.bodyLabelTodo')
                : t('teamwork.capture.bodyLabelNote')
            }
            value={body}
            onChangeText={(value) => {
              setBody(value);
              if (validationError) setValidationError(null);
            }}
            placeholder={
              kind === 'todo'
                ? t('teamwork.capture.bodyPlaceholderTodo')
                : t('teamwork.capture.bodyPlaceholderNote')
            }
            placeholderTextColor={palette.muted}
            editable={!submitting}
            multiline
            textAlignVertical="top"
            style={[
              styles.input,
              {
                minHeight: 92,
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />

          {kind === 'todo' ? (
            <>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.capture.dueLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.capture.dueNone')}
                  selected={duePreset === 'none'}
                  disabled={submitting}
                  onPress={() => setDuePreset('none')}
                />
                <ChoiceChip
                  label={t('teamwork.capture.dueToday')}
                  selected={duePreset === 'today'}
                  disabled={submitting}
                  onPress={() => setDuePreset('today')}
                />
                <ChoiceChip
                  label={t('teamwork.capture.dueTomorrow')}
                  selected={duePreset === 'tomorrow'}
                  disabled={submitting}
                  onPress={() => setDuePreset('tomorrow')}
                />
                <ChoiceChip
                  label={t('teamwork.capture.dueNextMonday')}
                  selected={duePreset === 'nextMonday'}
                  disabled={submitting}
                  onPress={() => setDuePreset('nextMonday')}
                />
              </View>

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.capture.priorityLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.item.priorityBadge', { priority: '1' })}
                  selected={priority === 1}
                  disabled={submitting}
                  onPress={() => setPriority(1)}
                />
                <ChoiceChip
                  label={t('teamwork.item.priorityBadge', { priority: '2' })}
                  selected={priority === 2}
                  disabled={submitting}
                  onPress={() => setPriority(2)}
                />
                <ChoiceChip
                  label={t('teamwork.item.priorityBadge', { priority: '3' })}
                  selected={priority === 3}
                  disabled={submitting}
                  onPress={() => setPriority(3)}
                />
                <ChoiceChip
                  label={t('teamwork.capture.priorityNormal')}
                  selected={priority === 4}
                  disabled={submitting}
                  onPress={() => setPriority(4)}
                />
              </View>
            </>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.capture.privacyHint')}
          </Text>

          {validationError ? <Body tone="danger">{validationError}</Body> : null}

          <PrimaryButton
            label={
              submitting
                ? t('teamwork.capture.submitting')
                : kind === 'todo'
                  ? t('teamwork.capture.submitTodo')
                  : t('teamwork.capture.submitNote')
            }
            busy={submitting}
            disabled={!canSaveOffline || submitting}
            onPress={() => void handleSubmit()}
          />
        </View>
      ) : (
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.border },
          ]}
        >
          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.voice.dictationHint')}
          </Text>

          {webSpeechAvailable ? (
            <View style={styles.actionsRow}>
              {speechBusy ? (
                <DangerButton
                  label={t('teamwork.voice.stopDictation')}
                  disabled={submitting}
                  onPress={handleToggleWebSpeech}
                />
              ) : (
                <PrimaryButton
                  label={t('teamwork.voice.startDictation')}
                  disabled={submitting}
                  onPress={handleToggleWebSpeech}
                />
              )}
              <ChoiceChip
                label={t('teamwork.voice.langVi')}
                selected={speechLang === 'vi-VN'}
                disabled={speechBusy || submitting}
                onPress={() => {
                  if (speechLang === 'vi-VN') return;
                  setSpeechLang('vi-VN');
                  onResetVoiceAi?.();
                  if (transcript.trim().length > 0) {
                    applyOfflineParse(transcript, { localeOverride: 'vi' });
                  }
                }}
              />
              <ChoiceChip
                label={t('teamwork.voice.langEn')}
                selected={speechLang === 'en-US'}
                disabled={speechBusy || submitting}
                onPress={() => {
                  if (speechLang === 'en-US') return;
                  setSpeechLang('en-US');
                  onResetVoiceAi?.();
                  if (transcript.trim().length > 0) {
                    applyOfflineParse(transcript, { localeOverride: 'en' });
                  }
                }}
              />
            </View>
          ) : null}

          {speechStatusText ? (
            <Banner
              tone={
                speechState === 'permission_denied' ||
                speechState === 'network' ||
                speechState === 'error'
                  ? 'warn'
                  : 'info'
              }
            >
              <Body tone={speechState === 'listening' ? 'normal' : 'warning'}>
                {speechStatusText}
              </Body>
            </Banner>
          ) : null}

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('teamwork.voice.transcriptLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.voice.transcriptLabel')}
            value={transcript}
            onChangeText={handleTranscriptChange}
            placeholder={t('teamwork.voice.transcriptPlaceholder')}
            placeholderTextColor={palette.muted}
            editable={!submitting && !speechBusy}
            multiline
            maxLength={VOICE_TRANSCRIPT_MAX}
            textAlignVertical="top"
            style={[
              styles.input,
              {
                minHeight: 104,
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />

          <View style={styles.actionsRow}>
            <SecondaryButton
              label={
                voiceAiStructuring
                  ? t('teamwork.voice.structuring')
                  : t('teamwork.voice.structureButton')
              }
              accessibilityLabel={t('teamwork.voice.structureA11y')}
              busy={voiceAiStructuring}
              disabled={submitting || voiceAiStructuring || speechBusy}
              onPress={handleStructureTap}
            />
            <SecondaryButton
              label={t('teamwork.voice.pasteButton')}
              accessibilityLabel={t('teamwork.voice.pasteA11y')}
              disabled={submitting || voiceAiStructuring || speechBusy}
              onPress={() => void handlePasteTranscript()}
            />
            <SecondaryButton
              label={t('teamwork.voice.clearButton')}
              accessibilityLabel={t('teamwork.voice.clearA11y')}
              disabled={submitting || voiceAiStructuring}
              onPress={handleClearVoice}
            />
          </View>

          {clipboardNotice ? (
            <Text style={[styles.meta, { color: palette.warning }]}>{clipboardNotice}</Text>
          ) : null}

          {localParsedNotice ? (
            <Banner tone="info">
              <Body tone="muted">
                {localParsedNotice === 'note_local'
                  ? t('teamwork.voice.noteParsedLocalHint')
                  : t('teamwork.voice.offlineParsedHint')}
              </Body>
            </Banner>
          ) : null}

          {voiceAiResult ? (
            <Banner tone={voiceAiResult.source === 'ai' ? 'warn' : 'info'}>
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    voiceAiResult.source === 'ai'
                      ? t('teamwork.voice.badgeAi')
                      : t('teamwork.voice.badgeDeterministic')
                  }
                  tone={voiceAiResult.source === 'ai' ? 'warn' : 'info'}
                />
              </View>
              {aiHintKey ? (
                <Body tone={voiceAiResult.source === 'ai' ? 'warning' : 'muted'}>
                  {t(aiHintKey)}
                </Body>
              ) : null}
            </Banner>
          ) : null}

          {voiceAiError ? (
            <Banner tone="warn">
              <Body tone="warning">{voiceAiError}</Body>
            </Banner>
          ) : null}

          {voiceContextLoading ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.voice.contextLoading')}
            </Text>
          ) : isOfflineOrReadOnly ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.voice.contextOfflineHint')}
            </Text>
          ) : null}

          <View style={[styles.divider, { backgroundColor: palette.border }]} />

          <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
            {t('teamwork.voice.previewHeading')}
          </Text>

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('teamwork.voice.targetLabel')}
          </Text>
          <View style={styles.actionsRow}>
            <ChoiceChip
              label={t('teamwork.voice.targetTodo')}
              selected={voiceTarget === 'todo'}
              disabled={submitting || !canCreateTodo}
              onPress={() => {
                if (voiceTarget === 'todo') return;
                markDirty('target');
                setVoiceTarget('todo');
                setVoiceValidationError(null);
                // Preserve metered @Vy structured fields when switching between todo and project_task.
                if (voiceAiResult?.source !== 'ai' && transcript.trim().length > 0) {
                  applyOfflineParse(transcript, { targetOverride: 'todo' });
                }
              }}
            />
            <ChoiceChip
              label={t('teamwork.voice.targetProjectTask')}
              selected={voiceTarget === 'project_task'}
              disabled={submitting || isOfflineOrReadOnly || !canCreateProjectTask}
              onPress={() => {
                if (voiceTarget === 'project_task') return;
                markDirty('target');
                setVoiceTarget('project_task');
                setVoiceValidationError(null);
                // Preserve metered @Vy structured fields when switching between todo and project_task.
                if (voiceAiResult?.source !== 'ai' && transcript.trim().length > 0) {
                  applyOfflineParse(transcript, { targetOverride: 'project_task' });
                }
              }}
            />
            <ChoiceChip
              label={t('teamwork.voice.targetNote')}
              selected={voiceTarget === 'note'}
              disabled={submitting || !canCreateNote}
              onPress={() => {
                if (voiceTarget === 'note') return;
                markDirty('target');
                setVoiceTarget('note');
                setVoiceValidationError(null);
                // Switching to a private note drops any @Vy task-structuring badge and restores
                // full unstripped dictated text via local note parsing.
                onResetVoiceAi?.();
                if (transcript.trim().length > 0) {
                  applyOfflineParse(transcript, { targetOverride: 'note' });
                }
              }}
            />
          </View>

          {voiceTarget === 'project_task' && isOfflineOrReadOnly ? (
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.voice.projectTaskOfflineHint')}</Body>
            </Banner>
          ) : null}

          {voiceTarget === 'project_task' ? (
            <>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.voice.projectLabel')}
              </Text>
              {writableProjects.length === 0 ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.voice.noWritableProjects')}
                </Text>
              ) : (
                <View style={styles.actionsRow}>
                  {writableProjects.map((proj) => (
                    <ChoiceChip
                      key={proj.id}
                      label={proj.name}
                      selected={voiceProjectId === proj.id}
                      disabled={submitting}
                      onPress={() => {
                        markDirty('project');
                        setVoiceProjectId(proj.id);
                        setVoiceValidationError(null);
                      }}
                    />
                  ))}
                </View>
              )}
            </>
          ) : null}

          {voiceTarget === 'todo' && personalLists.length > 0 ? (
            <>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.voice.listLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.voice.listNone')}
                  selected={isOfflineOrReadOnly || voiceListId === ''}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('list');
                    setVoiceListId('');
                  }}
                />
                {personalLists.map((list) => (
                  <ChoiceChip
                    key={list.id}
                    label={list.name}
                    selected={!isOfflineOrReadOnly && voiceListId === list.id}
                    disabled={submitting || isOfflineOrReadOnly}
                    onPress={() => {
                      markDirty('list');
                      setVoiceListId(list.id);
                    }}
                  />
                ))}
              </View>
              {isOfflineOrReadOnly ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.voice.listOfflineHint')}
                </Text>
              ) : null}
            </>
          ) : null}

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('teamwork.capture.titleLabel')}
          </Text>
          <TextInput
            accessibilityLabel={t('teamwork.capture.titleLabel')}
            value={voiceTitle}
            onChangeText={(value) => {
              markDirty('title');
              setVoiceTitle(value);
              if (voiceValidationError) setVoiceValidationError(null);
            }}
            placeholder={
              voiceTarget === 'note'
                ? t('teamwork.capture.titlePlaceholderNote')
                : t('teamwork.capture.titlePlaceholderTodo')
            }
            placeholderTextColor={palette.muted}
            editable={!submitting}
            returnKeyType="done"
            style={[
              styles.input,
              {
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {voiceTarget === 'note'
              ? t('teamwork.capture.bodyLabelNote')
              : t('teamwork.capture.bodyLabelTodo')}
          </Text>
          <TextInput
            accessibilityLabel={
              voiceTarget === 'note'
                ? t('teamwork.capture.bodyLabelNote')
                : t('teamwork.capture.bodyLabelTodo')
            }
            value={voiceDescription}
            onChangeText={(value) => {
              markDirty('description');
              setVoiceDescription(value);
              if (voiceValidationError) setVoiceValidationError(null);
            }}
            placeholder={
              voiceTarget === 'note'
                ? t('teamwork.capture.bodyPlaceholderNote')
                : t('teamwork.capture.bodyPlaceholderTodo')
            }
            placeholderTextColor={palette.muted}
            editable={!submitting}
            multiline
            textAlignVertical="top"
            style={[
              styles.input,
              {
                minHeight: 80,
                borderColor: palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />

          {voiceTarget !== 'note' ? (
            <>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.capture.dueLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.capture.dueNone')}
                  selected={voiceDueOn.trim() === ''}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('dueOn');
                    markDirty('dueTime');
                    setVoiceDueOn('');
                    setVoiceDueTime('');
                  }}
                />
                <ChoiceChip
                  label={t('teamwork.capture.dueToday')}
                  selected={voiceDueOn.trim() === quickDates.today}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('dueOn');
                    setVoiceDueOn(quickDates.today);
                  }}
                />
                <ChoiceChip
                  label={t('teamwork.capture.dueTomorrow')}
                  selected={voiceDueOn.trim() === quickDates.tomorrow}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('dueOn');
                    setVoiceDueOn(quickDates.tomorrow);
                  }}
                />
                <ChoiceChip
                  label={t('teamwork.capture.dueNextMonday')}
                  selected={voiceDueOn.trim() === quickDates.nextMonday}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('dueOn');
                    setVoiceDueOn(quickDates.nextMonday);
                  }}
                />
              </View>

              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('teamwork.voice.dueCustomLabel')}
              </Text>
              <TextInput
                accessibilityLabel={t('teamwork.voice.dueCustomLabel')}
                value={voiceDueOn}
                onChangeText={(value) => {
                  markDirty('dueOn');
                  setVoiceDueOn(value);
                  if (!value.trim()) setVoiceDueTime('');
                  if (voiceValidationError) setVoiceValidationError(null);
                }}
                placeholder={t('teamwork.voice.dueCustomPlaceholder')}
                placeholderTextColor={palette.muted}
                editable={!submitting}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  {
                    borderColor: palette.border,
                    color: palette.text,
                    backgroundColor: palette.background,
                  },
                ]}
              />

              {voiceDueOn.trim().length > 0 ? (
                <>
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.voice.dueTimeInputLabel')}
                  </Text>
                  <View style={styles.row}>
                    <TextInput
                      accessibilityLabel={t('teamwork.voice.dueTimeInputLabel')}
                      value={voiceDueTime}
                      onChangeText={(value) => {
                        markDirty('dueTime');
                        setVoiceDueTime(value);
                        if (voiceValidationError) setVoiceValidationError(null);
                      }}
                      placeholder={t('teamwork.voice.dueTimePlaceholder')}
                      placeholderTextColor={palette.muted}
                      editable={!submitting}
                      autoCapitalize="none"
                      autoCorrect={false}
                      maxLength={5}
                      style={[
                        styles.input,
                        {
                          flex: 1,
                          minWidth: 140,
                          borderColor: palette.border,
                          color: palette.text,
                          backgroundColor: palette.background,
                        },
                      ]}
                    />
                    {voiceDueTime.trim().length > 0 ? (
                      <SecondaryButton
                        label={t('teamwork.voice.dueTimeClearButton')}
                        accessibilityLabel={t('teamwork.voice.dueTimeClearA11y')}
                        disabled={submitting}
                        onPress={() => {
                          markDirty('dueTime');
                          setVoiceDueTime('');
                          if (voiceValidationError) setVoiceValidationError(null);
                        }}
                      />
                    ) : null}
                  </View>
                </>
              ) : null}

              <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                {t('teamwork.capture.priorityLabel')}
              </Text>
              <View style={styles.actionsRow}>
                <ChoiceChip
                  label={t('teamwork.item.priorityBadge', { priority: '1' })}
                  selected={voiceTodoPriority === 1}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('priority');
                    setVoiceTodoPriority(1);
                    setVoiceProjectPriority(todoPriorityToProjectPriority(1, true));
                  }}
                />
                <ChoiceChip
                  label={t('teamwork.item.priorityBadge', { priority: '2' })}
                  selected={voiceTodoPriority === 2}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('priority');
                    setVoiceTodoPriority(2);
                    setVoiceProjectPriority(todoPriorityToProjectPriority(2, true));
                  }}
                />
                <ChoiceChip
                  label={t('teamwork.item.priorityBadge', { priority: '3' })}
                  selected={voiceTodoPriority === 3}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('priority');
                    setVoiceTodoPriority(3);
                    setVoiceProjectPriority(todoPriorityToProjectPriority(3, true));
                  }}
                />
                <ChoiceChip
                  label={t('teamwork.capture.priorityNormal')}
                  selected={projectPriorityToTodoPriority(voiceProjectPriority) === 4 && voiceTodoPriority === 4}
                  disabled={submitting}
                  onPress={() => {
                    markDirty('priority');
                    setVoiceTodoPriority(4);
                    setVoiceProjectPriority('none');
                  }}
                />
              </View>
            </>
          ) : null}

          <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
            {t('teamwork.voice.checklistLabel', {
              count: String(voiceChecklist.length),
              max: String(VOICE_CHECKLIST_MAX),
            })}
          </Text>
          {voiceChecklist.map((step, index) => (
            <View key={`step-${index}`} style={styles.row}>
              <TextInput
                accessibilityLabel={t('teamwork.voice.checklistStepA11y', {
                  index: String(index + 1),
                })}
                value={step}
                onChangeText={(value) => handleUpdateChecklistStep(index, value)}
                editable={!submitting}
                maxLength={VOICE_CHECKLIST_ITEM_MAX}
                style={[
                  styles.input,
                  {
                    flex: 1,
                    minWidth: 160,
                    borderColor: palette.border,
                    color: palette.text,
                    backgroundColor: palette.background,
                  },
                ]}
              />
              <SecondaryButton
                label={t('teamwork.voice.checklistRemoveButton')}
                accessibilityLabel={t('teamwork.voice.checklistRemoveA11y', { step })}
                disabled={submitting}
                onPress={() => handleRemoveChecklistStep(index)}
              />
            </View>
          ))}

          {voiceChecklist.length < VOICE_CHECKLIST_MAX ? (
            <View style={styles.row}>
              <TextInput
                accessibilityLabel={t('teamwork.voice.checklistAddA11y')}
                value={newStepText}
                onChangeText={setNewStepText}
                placeholder={t('teamwork.voice.checklistAddPlaceholder')}
                placeholderTextColor={palette.muted}
                editable={!submitting}
                maxLength={VOICE_CHECKLIST_ITEM_MAX}
                returnKeyType="done"
                onSubmitEditing={handleAddChecklistStep}
                style={[
                  styles.input,
                  {
                    flex: 1,
                    minWidth: 160,
                    borderColor: palette.border,
                    color: palette.text,
                    backgroundColor: palette.background,
                  },
                ]}
              />
              <SecondaryButton
                label={t('teamwork.voice.checklistAddButton')}
                disabled={submitting || newStepText.trim().length === 0}
                onPress={handleAddChecklistStep}
              />
            </View>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {voiceTarget === 'project_task'
              ? t('teamwork.voice.confirmHintProject')
              : t('teamwork.voice.confirmHintPrivate')}
          </Text>

          {voiceValidationError ? <Body tone="danger">{voiceValidationError}</Body> : null}

          <PrimaryButton
            label={
              submitting
                ? t('teamwork.capture.submitting')
                : voiceTarget === 'project_task'
                  ? t('teamwork.voice.submitProjectTask')
                  : voiceTarget === 'note'
                    ? t('teamwork.capture.submitNote')
                    : t('teamwork.capture.submitTodo')
            }
            busy={submitting}
            disabled={voiceConfirmDisabled}
            onPress={() => void handleConfirmVoiceSave()}
          />
        </View>
      )}

      <View style={styles.row}>
        <SectionHeading>
          {t('teamwork.queue.heading', { count: String(items.length) })}
        </SectionHeading>
        {items.length > 0 ? (
          <SecondaryButton
            label={syncingQueue ? t('teamwork.queue.syncing') : t('teamwork.queue.syncNow')}
            busy={syncingQueue}
            disabled={isOfflineOrReadOnly || syncingQueue}
            onPress={onSyncNow}
          />
        ) : null}
      </View>

      {items.length === 0 ? (
        <Body tone="muted">{t('teamwork.queue.empty')}</Body>
      ) : (
        items.map((item) => {
          const statusLabel =
            item.status === 'syncing'
              ? t('teamwork.queue.statusSyncing')
              : item.status === 'failed'
                ? t('teamwork.queue.statusFailed')
                : t('teamwork.queue.statusPending');
          const statusTone =
            item.status === 'failed'
              ? 'danger'
              : item.status === 'syncing'
                ? 'info'
                : 'warn';

          return (
            <View
              key={item.id}
              style={[
                styles.card,
                {
                  backgroundColor: palette.surface,
                  borderColor: item.status === 'failed' ? palette.danger : palette.border,
                },
              ]}
            >
              <View style={styles.actionsRow}>
                <Badge
                  label={
                    item.kind === 'todo'
                      ? t('teamwork.capture.kindTodo')
                      : t('teamwork.capture.kindNote')
                  }
                  tone="info"
                />
                <Badge label={statusLabel} tone={statusTone} />
              </View>

              <Text style={[styles.cardTitle, { color: palette.text }]}>{item.title}</Text>

              {item.body.trim().length > 0 ? (
                <Text numberOfLines={3} style={[styles.meta, { color: palette.muted }]}>
                  {item.body.trim()}
                </Text>
              ) : null}

              <View style={styles.row}>
                {item.kind === 'todo' && item.dueOn ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('teamwork.item.dueOn', { date: formatDateShort(item.dueOn, locale) })}
                  </Text>
                ) : null}
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.queue.savedAt', {
                    time: formatDateTimeShort(item.createdAt, locale),
                  })}
                </Text>
              </View>

              {item.attempts > 0 ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('teamwork.queue.retryCount', { attempts: String(item.attempts) })}
                </Text>
              ) : null}

              {item.lastErrorMessage ? (
                <Body tone="danger">{item.lastErrorMessage}</Body>
              ) : null}

              <View style={styles.actionsRow}>
                {item.retryable ? (
                  <SecondaryButton
                    label={t('teamwork.queue.retry')}
                    accessibilityLabel={`${t('teamwork.queue.retry')}: ${item.title}`}
                    disabled={isOfflineOrReadOnly || syncingQueue || item.status === 'syncing'}
                    onPress={() => onRetryItem(item.id)}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.queue.remove')}
                  accessibilityLabel={`${t('teamwork.queue.remove')}: ${item.title}`}
                  disabled={syncingQueue && item.status === 'syncing'}
                  onPress={() => onRemoveItem(item.id)}
                />
              </View>
            </View>
          );
        })
      )}
    </ScrollView>
  );
}
