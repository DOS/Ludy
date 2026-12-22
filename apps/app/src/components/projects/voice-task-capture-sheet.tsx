// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 2 (#11627): Mobile-First Voice-to-Task Capture Sheet with live Web Speech
// dictation (vi-VN / en-US), graceful text/paste fallback, instant deterministic VI/EN parsing,
// optional on-demand metered @Vy structuring (zero auto-spend on mount), org/cache-epoch/scope
// staleness fencing, and 1-tap human-confirmed creation (zero auto-create).

import { useMutation, useQuery } from '@tanstack/react-query';
import {
  NOTE_TAGS_MAX,
  PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX,
  PROJECT_VOICE_CAPTURE_CHECKLIST_MAX,
  PROJECT_VOICE_CAPTURE_DESCRIPTION_MAX,
  PROJECT_VOICE_CAPTURE_TITLE_MAX,
  PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX,
  todoDueInstant,
  type ProjectTaskPriority,
  type ProjectVoiceCaptureAiState,
  type ProjectVoiceCaptureCandidate,
  type ProjectVoiceCaptureResult,
  type ProjectVoiceCaptureTarget,
  type TodoPriority,
} from '@ludy/kernel-contract';
import {
  parseVoiceTaskTranscript,
  projectPriorityToTodoPriority,
  todoPriorityToProjectPriority,
  type TodoQuickAddRecurrence,
} from '@ludy/l10n-vn';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import {
  createVoiceSpeechSession,
  isVoiceSpeechSupported,
  voiceSpeechLocaleFor,
  type VoiceSpeechLocale,
  type VoiceSpeechSession,
  type VoiceSpeechState,
} from '../../lib/voice-speech.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { VoiceMicIcon } from './voice-mic-icon.tsx';

interface VoiceTaskCaptureSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug: string;
  defaultTarget?: ProjectVoiceCaptureTarget | undefined;
  defaultProjectId?: string | null | undefined;
  defaultListId?: string | null | undefined;
  defaultDueOn?: string | null | undefined;
  initialProjects?: readonly ProjectVoiceCaptureCandidate[] | undefined;
  initialLists?: readonly ProjectVoiceCaptureCandidate[] | undefined;
  timeZoneOverride?: string | undefined;
  initialTranscript?: string | undefined;
  onCreated?: ((created: { target: ProjectVoiceCaptureTarget; title: string; projectId?: string | null }) => void) | undefined;
}

type VoiceAiNoticeKey =
  | 'aiStateOff'
  | 'aiStatePaused'
  | 'aiStateForbidden'
  | 'aiStateBudget'
  | 'aiStateBusy'
  | 'aiStateRefused'
  | 'aiStateUnavailable';

function aiStateToNoticeKey(state: ProjectVoiceCaptureAiState): VoiceAiNoticeKey | null {
  switch (state) {
    case 'off':
      return 'aiStateOff';
    case 'paused':
      return 'aiStatePaused';
    case 'forbidden':
      return 'aiStateForbidden';
    case 'budget':
      return 'aiStateBudget';
    case 'busy':
      return 'aiStateBusy';
    case 'refused':
      return 'aiStateRefused';
    case 'unavailable':
      return 'aiStateUnavailable';
    default:
      return null;
  }
}

function isBrowserOnline(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean') {
    return true;
  }
  return navigator.onLine;
}

type VoiceDirtyField =
  | 'target'
  | 'project'
  | 'list'
  | 'title'
  | 'description'
  | 'due'
  | 'recurrence'
  | 'priority'
  | 'checklist';

export function VoiceTaskCaptureSheet({
  open,
  onOpenChange,
  orgSlug,
  defaultTarget = 'todo',
  defaultProjectId = null,
  defaultListId = null,
  defaultDueOn = null,
  initialProjects = [],
  initialLists = [],
  timeZoneOverride,
  initialTranscript = '',
  onCreated,
}: VoiceTaskCaptureSheetProps) {
  const t = useTranslations('projects.voiceCapture');
  const tc = useTranslations('common');
  const rawLocale = useLocale();
  const locale: 'vi' | 'en' = rawLocale.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const timeZone = timeZoneOverride ?? browserTimeZone();

  const initialClippedTranscript = initialTranscript.slice(0, PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX);
  const initialParsed = useMemo(
    () =>
      initialClippedTranscript.trim().length > 0
        ? parseVoiceTaskTranscript(initialClippedTranscript, {
            timezone: timeZone,
            locale,
            projects: initialProjects,
            lists: initialLists,
          })
        : null,
    // Computed once for initial field seeding on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [speechLang, setSpeechLang] = useState<VoiceSpeechLocale>(() => voiceSpeechLocaleFor(locale));
  const captureLocale: 'vi' | 'en' = speechLang === 'en-US' ? 'en' : 'vi';
  const [speechState, setSpeechState] = useState<VoiceSpeechState>(() =>
    isVoiceSpeechSupported() ? 'idle' : 'unsupported',
  );
  const [transcript, setTranscript] = useState<string>(initialClippedTranscript);
  const [interimText, setInterimText] = useState<string>('');

  // Editable confirmation fields (populated deterministically on mount/change, or by @Vy on demand)
  const initialTarget: ProjectVoiceCaptureTarget = initialParsed?.projectHint
    ? 'project_task'
    : defaultTarget;
  const [target, setTarget] = useState<ProjectVoiceCaptureTarget>(initialTarget);
  const [projectId, setProjectId] = useState<string>(
    initialParsed?.projectHint?.id ?? defaultProjectId ?? '',
  );
  const [listId, setListId] = useState<string>(
    initialParsed?.listHint?.id ?? defaultListId ?? '',
  );
  const [title, setTitle] = useState<string>(
    initialParsed
      ? initialTarget === 'project_task'
        ? initialParsed.projectTitle
        : initialParsed.title
      : '',
  );
  const [description, setDescription] = useState<string>(initialParsed?.description ?? '');
  const [dueOn, setDueOn] = useState<string>(initialParsed?.dueOn ?? defaultDueOn ?? '');
  const [dueTime, setDueTime] = useState<string>(
    initialParsed?.dueOn ? (initialParsed.dueTime ?? '') : '',
  );
  const [projectPriority, setProjectPriority] = useState<ProjectTaskPriority>(
    initialParsed?.projectPriority ?? 'none',
  );
  const [todoPriority, setTodoPriority] = useState<TodoPriority>(
    initialParsed?.todoPriority ?? 4,
  );
  const [checklist, setChecklist] = useState<string[]>(initialParsed?.checklist ?? []);
  const [recurrence, setRecurrence] = useState<TodoQuickAddRecurrence | null>(
    initialParsed?.recurrence ?? null,
  );
  const recurrenceRef = useRef(recurrence);
  recurrenceRef.current = recurrence;
  const [tags, setTags] = useState<string[]>(initialParsed?.tags ?? []);
  const [newStepText, setNewStepText] = useState<string>('');

  const [vyResult, setVyResult] = useState<ProjectVoiceCaptureResult | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const sessionRef = useRef<VoiceSpeechSession | null>(null);
  const requestSeqRef = useRef(0);
  const dirtyFieldsRef = useRef<Set<VoiceDirtyField>>(new Set());
  const contextAppliedRef = useRef(false);
  const confirmKeyRef = useRef<{ signature: string; key: string } | null>(null);
  const scopeKeyRef = useRef('');
  const scopeKey = `${orgSlug}:${defaultTarget}:${defaultProjectId ?? ''}:${defaultListId ?? ''}`;
  scopeKeyRef.current = scopeKey;

  function markFieldDirty(field: VoiceDirtyField) {
    dirtyFieldsRef.current.add(field);
  }

  // Read-only context query: zero AI spend on mount, fetches caller-scoped writable projects/lists.
  const contextQuery = useQuery({
    ...orpc.projects.voiceCapture.context.queryOptions({ input: {} }),
    enabled: open,
  });

  const projects = useMemo<readonly ProjectVoiceCaptureCandidate[]>(() => {
    if (contextQuery.data) return contextQuery.data.projects;
    return initialProjects;
  }, [contextQuery.data, initialProjects]);

  const lists = useMemo<readonly ProjectVoiceCaptureCandidate[]>(() => {
    if (contextQuery.data) return contextQuery.data.lists;
    return initialLists;
  }, [contextQuery.data, initialLists]);

  const canCreateTodo = contextQuery.data ? contextQuery.data.canCreateTodo : true;
  const canCreateProjectTask = contextQuery.data
    ? contextQuery.data.canCreateProjectTask
    : projects.length > 0 || defaultTarget === 'project_task';

  // Instant deterministic parse preview (zero AI calls; follows selected dictation captureLocale)
  const deterministicPreview = useMemo(
    () =>
      parseVoiceTaskTranscript(transcript, {
        timezone: timeZone,
        locale: captureLocale,
        projects,
        lists,
      }),
    [transcript, timeZone, captureLocale, projects, lists],
  );

  // Reset ALL draft state cleanly when org/scope changes so org A data never bleeds into org B
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      requestSeqRef.current += 1;
      dirtyFieldsRef.current.clear();
      contextAppliedRef.current = false;
      confirmKeyRef.current = null;
      sessionRef.current?.dispose();
      sessionRef.current = null;
      setSpeechState(isVoiceSpeechSupported() ? 'idle' : 'unsupported');
      setTranscript('');
      setInterimText('');
      setTarget(defaultTarget);
      setProjectId(defaultProjectId ?? '');
      setListId(defaultListId ?? '');
      setTitle('');
      setDescription('');
      setDueOn(defaultDueOn ?? '');
      setDueTime('');
      setProjectPriority('none');
      setTodoPriority(4);
      setChecklist([]);
      setRecurrence(null);
      setTags([]);
      setNewStepText('');
      setVyResult(null);
      setVyError(null);
      setSubmitError(null);
    }
  }, [scopeKey, defaultTarget, defaultProjectId, defaultListId, defaultDueOn]);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      sessionRef.current?.dispose();
      sessionRef.current = null;
      setSpeechState(isVoiceSpeechSupported() ? 'idle' : 'unsupported');
      setInterimText('');
      return;
    }
    setSpeechState(isVoiceSpeechSupported() ? 'idle' : 'unsupported');
  }, [open]);

  // Dispose Web Speech recognition on unmount
  useEffect(() => {
    return () => {
      sessionRef.current?.dispose();
      sessionRef.current = null;
    };
  }, []);

  // Keep target valid if Notes is disabled
  useEffect(() => {
    if (target === 'todo' && !canCreateTodo && canCreateProjectTask) {
      setTarget('project_task');
    }
  }, [target, canCreateTodo, canCreateProjectTask]);

  // Re-apply project/list hints once when contextQuery first resolves for seeded drafts (only untouched fields)
  useEffect(() => {
    if (!open || !contextQuery.data || contextAppliedRef.current) return;
    contextAppliedRef.current = true;
    if (transcript.trim().length === 0) return;
    applyDeterministicRef.current(transcript);
  }, [open, contextQuery.data, transcript]);

  function applyDeterministicToFields(nextTranscript: string, localeOverride?: 'vi' | 'en') {
    const dirty = dirtyFieldsRef.current;
    const parsed = parseVoiceTaskTranscript(nextTranscript, {
      timezone: timeZone,
      locale: localeOverride ?? captureLocale,
      projects,
      lists,
    });

    let effectiveTarget: ProjectVoiceCaptureTarget = target;
    if (!dirty.has('target')) {
      if (parsed.projectHint && canCreateProjectTask) {
        effectiveTarget = 'project_task';
        setTarget('project_task');
        if (!dirty.has('project')) setProjectId(parsed.projectHint.id);
        if (!dirty.has('list')) setListId(defaultListId ?? '');
      } else if (parsed.listHint && canCreateTodo) {
        effectiveTarget = 'todo';
        setTarget('todo');
        if (!dirty.has('project')) setProjectId(defaultProjectId ?? '');
        if (!dirty.has('list')) setListId(parsed.listHint.id);
      } else {
        const restoredTarget: ProjectVoiceCaptureTarget =
          defaultTarget === 'todo' && !canCreateTodo && canCreateProjectTask
            ? 'project_task'
            : defaultTarget;
        effectiveTarget = restoredTarget;
        setTarget(restoredTarget);
        if (!dirty.has('project')) setProjectId(defaultProjectId ?? '');
        if (!dirty.has('list')) setListId(defaultListId ?? '');
      }
    } else {
      if (effectiveTarget === 'project_task' && parsed.projectHint && !dirty.has('project')) {
        setProjectId(parsed.projectHint.id);
      }
      if (effectiveTarget === 'todo' && parsed.listHint && !dirty.has('list')) {
        setListId(parsed.listHint.id);
      }
    }

    if (!dirty.has('title')) {
      setTitle(effectiveTarget === 'project_task' ? parsed.projectTitle : parsed.title);
    }
    if (!dirty.has('description')) {
      setDescription(parsed.description);
    }
    if (!dirty.has('due')) {
      setDueOn(parsed.dueOn ?? defaultDueOn ?? '');
      setDueTime(parsed.dueOn ? (parsed.dueTime ?? '') : '');
    }
    if (!dirty.has('recurrence')) {
      setRecurrence(parsed.dueOn || defaultDueOn || dueOn ? parsed.recurrence : null);
    }
    if (!dirty.has('priority')) {
      setProjectPriority(parsed.projectPriority);
      setTodoPriority(parsed.todoPriority);
    }
    if (!dirty.has('checklist')) {
      setChecklist(parsed.checklist);
    }
    setTags(parsed.tags);
  }

  const applyDeterministicRef = useRef(applyDeterministicToFields);
  applyDeterministicRef.current = applyDeterministicToFields;

  function handleTranscriptChange(nextRaw: string) {
    const clipped = nextRaw.slice(0, PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX);
    requestSeqRef.current += 1;
    setTranscript(clipped);
    setVyResult(null);
    setVyError(null);
    setSubmitError(null);
    applyDeterministicRef.current(clipped);
  }

  function handleToggleDictation() {
    setSubmitError(null);
    if (speechState === 'listening') {
      sessionRef.current?.stop();
      return;
    }
    if (!isVoiceSpeechSupported()) {
      setSpeechState('unsupported');
      return;
    }
    sessionRef.current?.dispose();
    const session = createVoiceSpeechSession({
      lang: speechLang,
      continuous: true,
      interimResults: true,
      initialTranscript: transcript,
      onStateChange: (nextState) => {
        setSpeechState(nextState);
        if (nextState !== 'listening') {
          setInterimText('');
        }
      },
      onTranscript: ({ combinedTranscript, interimTranscript }) => {
        const clipped = combinedTranscript.slice(0, PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX);
        requestSeqRef.current += 1;
        setInterimText(interimTranscript);
        setTranscript(clipped);
        setVyResult(null);
        setVyError(null);
        applyDeterministicRef.current(clipped);
      },
    });
    sessionRef.current = session;
    session.start(transcript);
  }

  // Optional on-demand @Vy structuring mutation (ZERO auto-spend on mount; networkMode: 'always' avoids offline lock)
  const structureMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (vars: {
      seq: number;
      org: string | null;
      epoch: number;
      scope: string;
      text: string;
    }) => {
      const result = await client.projects.voiceCapture.structure({
        transcript: vars.text,
        locale: captureLocale,
        timeZone,
        preferredTarget: target,
        preferredProjectId: projectId || null,
        preferredListId: listId || null,
      });
      return { vars, result };
    },
    onSuccess: ({ vars, result }) => {
      if (
        vars.seq !== requestSeqRef.current ||
        !isSameOrgContext(vars.org) ||
        vars.epoch !== getCacheEpoch(queryClient) ||
        vars.scope !== scopeKeyRef.current
      ) {
        return;
      }
      setVyResult(result);
      setVyError(null);
      if (result.source === 'deterministic') {
        // Keep the user's current edits intact when AI degrades to deterministic fallback.
        return;
      }
      const d = result.draft;
      const dirty = dirtyFieldsRef.current;
      if (!dirty.has('target') && !dirty.has('project') && !dirty.has('list')) {
        setTarget(d.target);
        setProjectId(d.projectId ?? '');
        setListId(d.listId ?? '');
      }
      if (!dirty.has('title')) {
        setTitle(d.title);
      }
      if (!dirty.has('description') && d.description.trim()) {
        setDescription(d.description.trim());
      }
      if (!dirty.has('due')) {
        // AI schema carries no recurrence field; keep deterministic due/recurrence when Vy omits dueOn on a recurring draft.
        if (d.dueOn !== null || recurrenceRef.current === null) {
          const nextDueOn = d.dueOn ?? defaultDueOn ?? '';
          setDueOn(nextDueOn);
          setDueTime(d.dueOn ? (d.dueTime ?? '') : '');
          if (!nextDueOn && !dirty.has('recurrence')) {
            setRecurrence(null);
          }
        }
      }
      if (!dirty.has('priority')) {
        setProjectPriority(d.projectPriority);
        setTodoPriority(d.todoPriority);
      }
      if (!dirty.has('checklist')) {
        setChecklist(d.checklist);
      }
    },
    onError: (err, vars) => {
      if (
        vars.seq !== requestSeqRef.current ||
        !isSameOrgContext(vars.org) ||
        vars.epoch !== getCacheEpoch(queryClient) ||
        vars.scope !== scopeKeyRef.current
      ) {
        return;
      }
      setVyError(errorMessage(err));
    },
  });

  function handleAskVyStructure() {
    const trimmed = transcript.trim();
    if (!trimmed || speechState === 'listening' || structureMutation.isPending) return;
    if (!isBrowserOnline()) {
      setVyError(t('offlineError'));
      return;
    }
    const seq = ++requestSeqRef.current;
    setVyError(null);
    structureMutation.mutate({
      seq,
      org: captureCurrentOrg(),
      epoch: getCacheEpoch(queryClient),
      scope: scopeKeyRef.current,
      text: trimmed,
    });
  }

  // Human-confirmed creation mutation (ZERO auto-create; stable idempotencyKey per unchanged draft; networkMode: 'always' avoids offline lock)
  const confirmMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (vars: {
      idempotencyKey: string;
      org: string | null;
      epoch: number;
      scope: string;
      target: ProjectVoiceCaptureTarget;
      title: string;
      description: string;
      projectId: string;
      listId: string;
      dueOn: string;
      dueTime: string;
      todoPriority: TodoPriority;
      projectPriority: ProjectTaskPriority;
      checklist: string[];
      recurrence: TodoQuickAddRecurrence | null;
      tags: string[];
    }) => {
      const cleanChecklist = vars.checklist
        .map((step) => step.trim().slice(0, PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX))
        .filter((step) => step.length > 0)
        .slice(0, PROJECT_VOICE_CAPTURE_CHECKLIST_MAX)
        .map((text) => ({ text, done: false }));

      if (vars.target === 'project_task') {
        if (!vars.projectId) {
          throw new Error('PROJECT_REQUIRED');
        }
        const dueIso = vars.dueOn
          ? todoDueInstant(vars.dueOn, vars.dueTime || '17:00', timeZone).toISOString()
          : undefined;
        await client.projects.createTask({
          idempotencyKey: vars.idempotencyKey,
          projectId: vars.projectId,
          title: vars.title,
          ...(vars.description ? { description: vars.description } : {}),
          assigneePositionId: null,
          ...(dueIso ? { due: dueIso } : {}),
          priority: vars.projectPriority,
          ...(cleanChecklist.length > 0 ? { checklist: cleanChecklist } : {}),
        });
        return { vars };
      }

      const boundedTags = vars.tags.slice(0, NOTE_TAGS_MAX);
      await client.notes.todos.create({
        idempotencyKey: vars.idempotencyKey,
        title: vars.title,
        details: vars.description,
        checklist: cleanChecklist,
        priority: vars.todoPriority,
        listId: vars.listId || null,
        dueOn: vars.dueOn || null,
        dueTime: vars.dueOn && vars.dueTime ? vars.dueTime : null,
        timeZone,
        reminder: 'auto',
        ...(boundedTags.length > 0 ? { tags: boundedTags } : {}),
        ...(vars.recurrence !== null ? { recurrence: vars.recurrence } : {}),
      });
      return { vars };
    },
    onSuccess: ({ vars }) => {
      if (
        !isSameOrgContext(vars.org) ||
        vars.epoch !== getCacheEpoch(queryClient) ||
        vars.scope !== scopeKeyRef.current
      ) {
        return;
      }
      if (vars.target === 'project_task') {
        void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      } else {
        void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
      }
      toast(t('createdToast', { title: vars.title }), 'success');
      onCreated?.({
        target: vars.target,
        title: vars.title,
        projectId: vars.target === 'project_task' ? vars.projectId : null,
      });
      setTranscript('');
      setTitle('');
      setDescription('');
      setDueOn(defaultDueOn ?? '');
      setDueTime('');
      setProjectPriority('none');
      setTodoPriority(4);
      setChecklist([]);
      setRecurrence(null);
      setTags([]);
      setNewStepText('');
      dirtyFieldsRef.current.clear();
      confirmKeyRef.current = null;
      setVyResult(null);
      setVyError(null);
      setSubmitError(null);
      onOpenChange(false);
    },
    onError: (err, vars) => {
      if (
        !isSameOrgContext(vars.org) ||
        vars.epoch !== getCacheEpoch(queryClient) ||
        vars.scope !== scopeKeyRef.current
      ) {
        return;
      }
      if (err instanceof Error && err.message === 'PROJECT_REQUIRED') {
        setSubmitError(t('projectRequiredError'));
        return;
      }
      setSubmitError(errorMessage(err));
    },
  });

  function handleConfirmCreate() {
    if (confirmMutation.isPending || structureMutation.isPending || speechState === 'listening') return;
    requestSeqRef.current += 1;
    const cleanTitle = title.trim().slice(0, PROJECT_VOICE_CAPTURE_TITLE_MAX);
    if (!cleanTitle) {
      setSubmitError(t('titleRequiredError'));
      return;
    }
    if (target === 'project_task' && !projectId) {
      setSubmitError(t('projectRequiredError'));
      return;
    }
    if (!isBrowserOnline()) {
      setSubmitError(t('offlineError'));
      return;
    }
    setSubmitError(null);
    const trimmedDesc = description.trim().slice(0, PROJECT_VOICE_CAPTURE_DESCRIPTION_MAX);
    const trimmedDueOn = dueOn.trim();
    const trimmedDueTime = dueTime.trim();
    const submitRecurrence = target === 'todo' && trimmedDueOn.length > 0 ? recurrence : null;
    const submitTags = target === 'todo' ? tags : [];
    const draftSignature = JSON.stringify({
      orgSlug,
      target,
      title: cleanTitle,
      description: trimmedDesc,
      projectId,
      listId,
      dueOn: trimmedDueOn,
      dueTime: trimmedDueTime,
      todoPriority,
      projectPriority,
      checklist,
      recurrence: submitRecurrence,
      tags: submitTags,
    });
    if (!confirmKeyRef.current || confirmKeyRef.current.signature !== draftSignature) {
      confirmKeyRef.current = { signature: draftSignature, key: crypto.randomUUID() };
    }
    confirmMutation.mutate({
      idempotencyKey: confirmKeyRef.current.key,
      org: captureCurrentOrg(),
      epoch: getCacheEpoch(queryClient),
      scope: scopeKeyRef.current,
      target,
      title: cleanTitle,
      description: trimmedDesc,
      projectId,
      listId,
      dueOn: trimmedDueOn,
      dueTime: trimmedDueTime,
      todoPriority,
      projectPriority,
      checklist,
      recurrence: submitRecurrence,
      tags: submitTags,
    });
  }

  function handleAddStep() {
    const clean = newStepText.trim().slice(0, PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX);
    if (!clean || checklist.length >= PROJECT_VOICE_CAPTURE_CHECKLIST_MAX) return;
    markFieldDirty('checklist');
    setChecklist((prev) => [...prev, clean]);
    setNewStepText('');
  }

  function handleUpdateStep(index: number, value: string) {
    const clipped = value.slice(0, PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX);
    markFieldDirty('checklist');
    setChecklist((prev) => prev.map((item, i) => (i === index ? clipped : item)));
  }

  function handleRemoveStep(index: number) {
    markFieldDirty('checklist');
    setChecklist((prev) => prev.filter((_, i) => i !== index));
  }

  const aiNoticeKey = vyResult ? aiStateToNoticeKey(vyResult.aiState) : null;
  const speechStatusText =
    speechState === 'listening'
      ? t('statusListening')
      : speechState === 'unsupported'
        ? t('statusUnsupported')
        : speechState === 'permission_denied'
          ? t('statusPermissionDenied')
          : speechState === 'no_speech'
            ? t('statusNoSpeech')
            : speechState === 'network'
              ? t('statusNetwork')
              : speechState === 'error'
                ? t('statusError')
                : null;

  const canConfirm =
    speechState !== 'listening' &&
    !structureMutation.isPending &&
    title.trim().length > 0 &&
    !confirmMutation.isPending &&
    (target === 'todo' ? canCreateTodo : canCreateProjectTask && projectId.length > 0);

  return (
    <Sheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && confirmMutation.isPending) return;
        onOpenChange(nextOpen);
      }}
    >
      <SheetContent
        closeLabel={tc('close')}
        className="sm:max-w-lg"
        data-testid="voice-task-capture-sheet"
      >
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4 p-4">
          {/* Voice recording bar + language toggle */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant={speechState === 'listening' ? 'destructive' : 'default'}
              disabled={speechState === 'unsupported' || confirmMutation.isPending}
              onClick={handleToggleDictation}
              data-testid="voice-capture-record-btn"
              aria-pressed={speechState === 'listening'}
              className="min-h-11 flex-1 gap-2"
            >
              <VoiceMicIcon />
              <span>{speechState === 'listening' ? t('stopDictation') : t('startDictation')}</span>
            </Button>

            <div className="flex items-center gap-1 rounded-md border border-border p-0.5">
              <Button
                type="button"
                size="sm"
                variant={speechLang === 'vi-VN' ? 'secondary' : 'ghost'}
                disabled={speechState === 'listening'}
                aria-pressed={speechLang === 'vi-VN'}
                onClick={() => {
                  if (speechLang === 'vi-VN') return;
                  requestSeqRef.current += 1;
                  setVyResult(null);
                  setVyError(null);
                  setSpeechLang('vi-VN');
                  if (transcript.trim().length > 0) {
                    applyDeterministicRef.current(transcript, 'vi');
                  }
                }}
                data-testid="voice-capture-lang-vi"
                className="min-h-11 px-2.5 text-xs md:min-h-9"
              >
                VI
              </Button>
              <Button
                type="button"
                size="sm"
                variant={speechLang === 'en-US' ? 'secondary' : 'ghost'}
                disabled={speechState === 'listening'}
                aria-pressed={speechLang === 'en-US'}
                onClick={() => {
                  if (speechLang === 'en-US') return;
                  requestSeqRef.current += 1;
                  setVyResult(null);
                  setVyError(null);
                  setSpeechLang('en-US');
                  if (transcript.trim().length > 0) {
                    applyDeterministicRef.current(transcript, 'en');
                  }
                }}
                data-testid="voice-capture-lang-en"
                className="min-h-11 px-2.5 text-xs md:min-h-9"
              >
                EN
              </Button>
            </div>
          </div>

          {speechStatusText && (
            <p
              role={speechState === 'permission_denied' || speechState === 'network' || speechState === 'error' ? 'alert' : 'status'}
              aria-live="polite"
              data-testid="voice-capture-speech-status"
              className={cn(
                'rounded-md border px-3 py-2 text-xs font-medium',
                speechState === 'listening'
                  ? 'border-primary/40 bg-primary/10 text-foreground'
                  : speechState === 'unsupported' || speechState === 'no_speech'
                    ? 'border-warning/40 bg-warning/10 text-warning'
                    : 'border-destructive/40 bg-destructive/10 text-destructive',
              )}
            >
              {speechStatusText}
            </p>
          )}

          {/* Editable transcript box (always works for paste / typing fallback) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="voice-capture-transcript">{t('transcriptLabel')}</Label>
              <span className="text-xs text-muted-foreground">
                {transcript.length}/{PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX}
              </span>
            </div>
            <Textarea
              id="voice-capture-transcript"
              rows={3}
              value={transcript}
              readOnly={speechState === 'listening' || confirmMutation.isPending}
              maxLength={PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX}
              onChange={(e) => handleTranscriptChange(e.target.value)}
              placeholder={t('transcriptPlaceholder')}
              data-testid="voice-capture-transcript"
            />
            {interimText && (
              <p className="text-xs italic text-muted-foreground" data-testid="voice-capture-interim">
                {interimText}
              </p>
            )}
          </div>

          {/* Live deterministic preview chips + visible recurrence chip whenever active */}
          {(transcript.trim().length > 0 || (target === 'todo' && recurrence !== null)) && (
            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid="voice-capture-preview-chips"
            >
              {transcript.trim().length > 0 && (
                <Badge variant="secondary">{t('deterministicBadge')}</Badge>
              )}
              {transcript.trim().length > 0 && deterministicPreview.dueOn && (
                <Badge variant="outline" data-testid="voice-chip-due">
                  {deterministicPreview.dueOn}
                  {deterministicPreview.dueTime ? ` ${deterministicPreview.dueTime}` : ''}
                </Badge>
              )}
              {transcript.trim().length > 0 && deterministicPreview.hasExplicitPriority && (
                <Badge variant="warning" data-testid="voice-chip-priority">
                  {t(`priorities.${deterministicPreview.projectPriority}`)}
                </Badge>
              )}
              {transcript.trim().length > 0 && deterministicPreview.checklist.length > 0 && (
                <Badge variant="outline" data-testid="voice-chip-checklist">
                  {t('checklistCountChip', { count: String(deterministicPreview.checklist.length) })}
                </Badge>
              )}
              {target === 'todo' && recurrence && (
                <Badge variant="outline" className="gap-1" data-testid="voice-chip-recurrence">
                  <span>
                    {recurrence.freq === 'daily'
                      ? t('recurrenceDaily')
                      : recurrence.freq === 'weekly'
                        ? t('recurrenceWeekly')
                        : t('recurrenceMonthly')}
                  </span>
                  <button
                    type="button"
                    disabled={confirmMutation.isPending}
                    aria-label={t('clearRecurrenceAria')}
                    data-testid="voice-capture-clear-recurrence"
                    onClick={() => {
                      markFieldDirty('recurrence');
                      setRecurrence(null);
                    }}
                    className="-my-2 -mr-1.5 inline-flex min-h-11 min-w-11 items-center justify-center rounded-sm hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
                  >
                    <ProjectIcon name="remove" className="size-3.5" />
                  </button>
                </Badge>
              )}
              {transcript.trim().length > 0 &&
                target === 'todo' &&
                tags.map((tag) => (
                  <Badge key={tag} variant="outline" data-testid="voice-chip-tag">
                    #{tag}
                  </Badge>
                ))}
              {transcript.trim().length > 0 && deterministicPreview.projectHint && (
                <Badge variant="outline" data-testid="voice-chip-project">
                  {deterministicPreview.projectHint.name}
                </Badge>
              )}
              {transcript.trim().length > 0 && deterministicPreview.listHint && (
                <Badge variant="outline" data-testid="voice-chip-list">
                  {deterministicPreview.listHint.name}
                </Badge>
              )}
            </div>
          )}

          {/* Optional on-demand @Vy structuring trigger (zero auto-spend on mount; disabled while listening) */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={
                speechState === 'listening' ||
                transcript.trim().length === 0 ||
                structureMutation.isPending ||
                confirmMutation.isPending
              }
              onClick={handleAskVyStructure}
              data-testid="voice-capture-vy-btn"
              className="min-h-11 gap-1.5"
            >
              <ProjectIcon name="sparkles" />
              <span>{structureMutation.isPending ? t('vyStructuring') : t('vyStructureBtn')}</span>
            </Button>
            <span className="text-xs text-muted-foreground">{t('manualConfirmHint')}</span>
          </div>

          {vyError && (
            <Alert
              variant="destructive"
              className="border-destructive/30 bg-destructive/10"
              data-testid="voice-capture-vy-error"
            >
              <AlertDescription>{vyError}</AlertDescription>
            </Alert>
          )}

          {vyResult && (
            <ProposalSurface
              proposed={vyResult.source === 'ai'}
              data-testid="voice-capture-vy-surface"
            >
              <CoworkerAttribution
                coworker="gm"
                badgeLabel={vyResult.source === 'ai' ? t('vyBadgeAi') : t('vyBadgeDeterministic')}
                badgeVariant={vyResult.source === 'ai' ? 'proposal' : 'secondary'}
                badgeTestId="voice-capture-vy-badge"
                source={aiNoticeKey ? t(aiNoticeKey) : t('vyStructuredProvenance')}
              />
            </ProposalSurface>
          )}

          {/* Target toggle: My Work To-Do vs Project Task */}
          <div className="space-y-1.5">
            <Label>{t('targetLabel')}</Label>
            <div className="grid grid-cols-2 gap-2" role="group" aria-label={t('targetLabel')}>
              <Button
                type="button"
                variant={target === 'todo' ? 'default' : 'outline'}
                aria-pressed={target === 'todo'}
                disabled={!canCreateTodo || confirmMutation.isPending}
                onClick={() => {
                  if (target === 'todo') return;
                  if (
                    !dirtyFieldsRef.current.has('title') &&
                    vyResult?.source !== 'ai' &&
                    transcript.trim().length > 0
                  ) {
                    setTitle(deterministicPreview.title);
                  }
                  markFieldDirty('target');
                  setTarget('todo');
                  setSubmitError(null);
                }}
                data-testid="voice-capture-target-todo"
                className="min-h-11 text-xs"
              >
                {t('targetTodo')}
              </Button>
              <Button
                type="button"
                variant={target === 'project_task' ? 'default' : 'outline'}
                aria-pressed={target === 'project_task'}
                disabled={!canCreateProjectTask || confirmMutation.isPending}
                onClick={() => {
                  if (target === 'project_task') return;
                  if (
                    !dirtyFieldsRef.current.has('title') &&
                    vyResult?.source !== 'ai' &&
                    transcript.trim().length > 0
                  ) {
                    setTitle(deterministicPreview.projectTitle);
                  }
                  markFieldDirty('target');
                  setTarget('project_task');
                  setSubmitError(null);
                }}
                data-testid="voice-capture-target-project"
                className="min-h-11 text-xs"
              >
                {t('targetProjectTask')}
              </Button>
            </div>
          </div>

          {/* Project or List selector */}
          {target === 'project_task' ? (
            <div className="space-y-1.5">
              <Label htmlFor="voice-capture-project">{t('projectLabel')}</Label>
              <NativeSelect
                id="voice-capture-project"
                value={projectId}
                disabled={confirmMutation.isPending}
                onChange={(e) => {
                  markFieldDirty('project');
                  markFieldDirty('target');
                  setProjectId(e.target.value);
                  setSubmitError(null);
                }}
                data-testid="voice-capture-project-select"
                className="min-h-11 w-full"
              >
                <NativeSelectOption value="">{t('projectPlaceholder')}</NativeSelectOption>
                {projects.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="voice-capture-list">{t('listLabel')}</Label>
              <NativeSelect
                id="voice-capture-list"
                value={listId}
                disabled={confirmMutation.isPending}
                onChange={(e) => {
                  markFieldDirty('list');
                  markFieldDirty('target');
                  setListId(e.target.value);
                }}
                data-testid="voice-capture-list-select"
                className="min-h-11 w-full"
              >
                <NativeSelectOption value="">{t('listInbox')}</NativeSelectOption>
                {lists.map((l) => (
                  <NativeSelectOption key={l.id} value={l.id}>
                    {l.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {/* Editable Title */}
          <div className="space-y-1.5">
            <Label htmlFor="voice-capture-title">{t('titleLabel')}</Label>
            <Input
              id="voice-capture-title"
              value={title}
              maxLength={PROJECT_VOICE_CAPTURE_TITLE_MAX}
              disabled={confirmMutation.isPending}
              onChange={(e) => {
                markFieldDirty('title');
                setTitle(e.target.value);
                setSubmitError(null);
              }}
              placeholder={t('titlePlaceholder')}
              data-testid="voice-capture-title"
              className="min-h-11"
            />
          </div>

          {/* Editable Due Date, Due Time & Priority */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="voice-capture-due-on">{t('dueDateLabel')}</Label>
              <Input
                id="voice-capture-due-on"
                type="date"
                value={dueOn}
                disabled={confirmMutation.isPending}
                onChange={(e) => {
                  markFieldDirty('due');
                  const next = e.target.value;
                  setDueOn(next);
                  if (!next) {
                    setDueTime('');
                    markFieldDirty('recurrence');
                    setRecurrence(null);
                  }
                }}
                data-testid="voice-capture-due-on"
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="voice-capture-due-time">{t('dueTimeLabel')}</Label>
              <Input
                id="voice-capture-due-time"
                type="time"
                value={dueTime}
                disabled={confirmMutation.isPending || dueOn.length === 0}
                onChange={(e) => {
                  markFieldDirty('due');
                  setDueTime(e.target.value);
                }}
                data-testid="voice-capture-due-time"
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="voice-capture-priority">{t('priorityLabel')}</Label>
              {target === 'project_task' ? (
                <NativeSelect
                  id="voice-capture-priority"
                  value={projectPriority}
                  disabled={confirmMutation.isPending}
                  onChange={(e) => {
                    markFieldDirty('priority');
                    const next = e.target.value as ProjectTaskPriority;
                    setProjectPriority(next);
                    setTodoPriority(projectPriorityToTodoPriority(next));
                  }}
                  data-testid="voice-capture-priority"
                  className="min-h-11 w-full"
                >
                  <NativeSelectOption value="none">{t('priorities.none')}</NativeSelectOption>
                  <NativeSelectOption value="low">{t('priorities.low')}</NativeSelectOption>
                  <NativeSelectOption value="medium">{t('priorities.medium')}</NativeSelectOption>
                  <NativeSelectOption value="high">{t('priorities.high')}</NativeSelectOption>
                  <NativeSelectOption value="urgent">{t('priorities.urgent')}</NativeSelectOption>
                </NativeSelect>
              ) : (
                <NativeSelect
                  id="voice-capture-priority"
                  value={String(todoPriority)}
                  disabled={confirmMutation.isPending}
                  onChange={(e) => {
                    markFieldDirty('priority');
                    const next = Number(e.target.value) as TodoPriority;
                    setTodoPriority(next);
                    setProjectPriority(todoPriorityToProjectPriority(next));
                  }}
                  data-testid="voice-capture-priority"
                  className="min-h-11 w-full"
                >
                  <NativeSelectOption value="4">{t('priorities.low')}</NativeSelectOption>
                  <NativeSelectOption value="3">{t('priorities.medium')}</NativeSelectOption>
                  <NativeSelectOption value="2">{t('priorities.high')}</NativeSelectOption>
                  <NativeSelectOption value="1">{t('priorities.urgent')}</NativeSelectOption>
                </NativeSelect>
              )}
            </div>
          </div>

          {/* Optional description */}
          <div className="space-y-1.5">
            <Label htmlFor="voice-capture-description">{t('descriptionLabel')}</Label>
            <Textarea
              id="voice-capture-description"
              rows={2}
              value={description}
              maxLength={PROJECT_VOICE_CAPTURE_DESCRIPTION_MAX}
              disabled={confirmMutation.isPending}
              onChange={(e) => {
                const next = e.target.value;
                if (next.trim().length > 0) {
                  markFieldDirty('description');
                } else {
                  dirtyFieldsRef.current.delete('description');
                }
                setDescription(next);
              }}
              placeholder={t('descriptionPlaceholder')}
              data-testid="voice-capture-description"
            />
          </div>

          {/* Editable checklist */}
          <div className="space-y-2">
            <Label>{t('checklistLabel')}</Label>
            {checklist.length > 0 && (
              <ul className="space-y-1.5" data-testid="voice-capture-checklist">
                {checklist.map((step, idx) => (
                  <li key={idx} className="flex items-center gap-1.5">
                    <Input
                      value={step}
                      maxLength={PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX}
                      disabled={confirmMutation.isPending}
                      aria-label={t('checklistStepAria', { index: String(idx + 1) })}
                      onChange={(e) => handleUpdateStep(idx, e.target.value)}
                      data-testid={`voice-capture-step-${idx}`}
                      className="min-h-11 flex-1 text-sm"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={confirmMutation.isPending}
                      onClick={() => handleRemoveStep(idx)}
                      aria-label={t('removeStepAria', { index: String(idx + 1) })}
                      data-testid={`voice-capture-remove-step-${idx}`}
                      className="min-h-11 min-w-11 shrink-0"
                    >
                      <ProjectIcon name="remove" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {checklist.length < PROJECT_VOICE_CAPTURE_CHECKLIST_MAX && (
              <div className="flex items-center gap-2">
                <Input
                  value={newStepText}
                  maxLength={PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX}
                  disabled={confirmMutation.isPending}
                  onChange={(e) => setNewStepText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddStep();
                    }
                  }}
                  placeholder={t('addStepPlaceholder')}
                  aria-label={t('addStepPlaceholder')}
                  data-testid="voice-capture-new-step"
                  className="min-h-11 flex-1 text-sm"
                />
                <Button
                  type="button"
                  variant="outline"
                  disabled={confirmMutation.isPending || newStepText.trim().length === 0}
                  onClick={handleAddStep}
                  data-testid="voice-capture-add-step-btn"
                  className="min-h-11 min-w-11 shrink-0"
                >
                  <ProjectIcon name="plus" />
                  <span>{t('addStepBtn')}</span>
                </Button>
              </div>
            )}
          </div>

          {submitError && (
            <Alert
              variant="destructive"
              className="border-destructive/30 bg-destructive/10"
              data-testid="voice-capture-submit-error"
            >
              <AlertDescription>{submitError}</AlertDescription>
            </Alert>
          )}
        </SheetBody>

        <SheetFooter className="border-t border-border p-4">
          <div className="flex w-full items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={confirmMutation.isPending}
              onClick={() => onOpenChange(false)}
              className="min-h-11"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              disabled={!canConfirm}
              onClick={handleConfirmCreate}
              data-testid="voice-capture-confirm-btn"
              className="min-h-11 gap-1.5"
            >
              <ProjectIcon name="check" />
              <span>
                {confirmMutation.isPending
                  ? t('creatingBtn')
                  : target === 'project_task'
                    ? t('confirmProjectTaskBtn')
                    : t('confirmTodoBtn')}
              </span>
            </Button>
          </div>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
