// SPDX-License-Identifier: AGPL-3.0-only
// Instant Meeting Transcript Drop Dialog (Wave 23 Slice 3, #9410, Refs #9407):
// lazily parses .vtt/.srt/raw transcripts only when open === true, displays a 0ms deterministic extract
// with speaker attribution and date provenance, allows optional @Vy refinement inside ProposalSurface
// without ever overwriting manual edits on deterministic fallback, supports Project Notebook default routing,
// and confirms Note + Tasks/To-dos with org/epoch guards and idempotent partial-retry recovery.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  NOTE_TRANSCRIPT_ACTION_ITEMS_MAX,
  NOTE_TRANSCRIPT_ACTION_TITLE_MAX,
  NOTE_TRANSCRIPT_BULLETS_MAX,
  NOTE_TRANSCRIPT_BULLET_CHARS_MAX,
  NOTE_TRANSCRIPT_DECISIONS_MAX,
  NOTE_TRANSCRIPT_MAX_BYTES,
  NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX,
  NOTE_TRANSCRIPT_SUMMARY_CHARS_MAX,
  PROJECT_TASK_TITLE_MAX,
  TODO_TITLE_MAX,
  isRealCalendarDate,
  zonedDate,
  type NoteTranscriptActionItemProposal,
  type NoteTranscriptDetectedFormat,
  type NoteTranscriptProposeResult,
  type NoteTranscriptSourceFormat,
  type NoteVisibility,
  type NoteVyStatus,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { taskDueFromDay } from '../../lib/agents.ts';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import {
  TranscriptFileValidationError,
  buildClientTranscriptProposalPreview,
  decodeTranscriptFileBytes,
  formatTranscriptNoteMarkdown,
  measureUtf8Bytes,
  resolveTranscriptIdempotencyKey,
  suggestTranscriptTitleFromFilename,
  transcriptFormatFromFilename,
  validateTranscriptUploadFile,
  type TranscriptIdempotencyEntry,
  type TranscriptLanguage,
} from '../../lib/note-transcript-import.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { setProjectDefaultNotebook, useProjectNotebookPrefs } from '../../lib/notes-nav-prefs.ts';
import { projectsInstalled } from '../../lib/projects.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { refreshNotes } from '../notes-panel.tsx';
import { refreshProjectQueries } from '../project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

interface EditableActionItem {
  localId: string;
  selected: boolean;
  title: string;
  speaker: string;
  dueOn: string;
}

export interface NoteTranscriptDialogCreatedResult {
  noteId: string;
  visibility: NoteVisibility;
  notebookId: string | null;
  projectId: string | null;
  createdCount: number;
  taskTarget: 'todo' | 'project';
}

export interface NoteTranscriptDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  notebooks: readonly NotebookSummary[];
  defaultNotebookId?: string | null | undefined;
  projectsEnabledOverride?: boolean | undefined;
  onCreated?: ((result: NoteTranscriptDialogCreatedResult) => void) | undefined;
  onOpenNote?: ((noteId: string, opts?: { visibility?: NoteVisibility; notebookId?: string | null }) => void) | undefined;
}

type TranscriptBlockedReason = 'off' | 'noModel' | 'forbidden' | 'paused' | 'budget';

function resolveTranscriptBlockedReason(
  status: NoteVyStatus | undefined,
  aiStatus: AiAvailabilityStatus,
): TranscriptBlockedReason | null {
  if (status && !status.available) {
    if (status.reason === 'off' && aiStatus === 'off') return 'noModel';
    return status.reason ?? 'off';
  }
  if (aiStatus === 'off') return 'noModel';
  if (aiStatus === 'budgetStop') return 'budget';
  return null;
}

function normalizeFallbackReasonKey(
  reason: string | null,
):
  | 'off'
  | 'noModel'
  | 'paused'
  | 'budget'
  | 'forbidden'
  | 'busy'
  | 'empty'
  | 'transcriptTooLong'
  | 'malformed'
  | 'unavailable' {
  switch (reason) {
    case 'off':
    case 'noModel':
    case 'paused':
    case 'budget':
    case 'forbidden':
    case 'busy':
    case 'empty':
    case 'malformed':
      return reason;
    case 'transcript_too_long':
      return 'transcriptTooLong';
    default:
      return 'unavailable';
  }
}

export function filterTranscriptNotebooksForVisibility(
  notebooks: readonly NotebookSummary[],
  visibility: NoteVisibility,
): NotebookSummary[] {
  if (visibility === 'org') {
    return notebooks.filter((nb) => nb.visibility === 'org');
  }
  return notebooks.filter((nb) => nb.visibility === 'org' || nb.mine);
}

function toEditableActionItems(
  items: readonly NoteTranscriptActionItemProposal[],
  seqRef: { current: number },
): EditableActionItem[] {
  return items.map((item) => {
    const seq = seqRef.current;
    seqRef.current += 1;
    return {
      localId: `tr-act-${seq}`,
      selected: true,
      title: item.title,
      speaker: item.speaker ?? '',
      dueOn: item.dueOn ?? '',
    };
  });
}

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars).trimEnd();
}

export function NoteTranscriptDialog({
  open,
  onOpenChange,
  slug,
  notebooks,
  defaultNotebookId = null,
  projectsEnabledOverride,
  onCreated,
  onOpenNote,
}: NoteTranscriptDialogProps) {
  const t = useTranslations('notes.transcriptImport');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const locale = useLocale();
  const language: TranscriptLanguage = locale.startsWith('en') ? 'en' : 'vi';
  const idPrefix = useId();
  const fallbackBannerId = useId();

  const hasProjects = projectsEnabledOverride ?? projectsInstalled();
  const projectNotebookPrefs = useProjectNotebookPrefs(slug);

  const statusQuery = useQuery({
    ...orpc.notes.proposeFromTranscriptStatus.queryOptions({ input: {} }),
    enabled: open,
    retry: false,
  });
  const ai = useAiAvailability('notes', { enabled: open });
  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: {} }),
    enabled: open && hasProjects,
    retry: false,
  });

  const openProjects = useMemo(
    () => (projectsQuery.data?.projects ?? []).filter((p) => p.status !== 'archived'),
    [projectsQuery.data?.projects],
  );

  const seqRef = useRef(1);
  const activeSessionRef = useRef(0);
  const draftVersionRef = useRef(0);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const wasOpenRef = useRef(false);
  const prevSlugRef = useRef(slug);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const titleHintRef = useRef<string | undefined>(undefined);
  const submittingRef = useRef(false);

  const createdNoteRef = useRef<{
    noteId: string;
    revision: number;
    tainted: boolean;
    visibility: NoteVisibility;
    notebookId: string | null;
    projectId: string | null;
    taskTarget: 'todo' | 'project';
    saveProjectDefault: boolean;
  } | null>(null);
  const completedActionIdsRef = useRef<Set<string>>(new Set());
  const noteCreateKeyRef = useRef<TranscriptIdempotencyEntry | null>(null);
  const projectConfirmKeyRef = useRef<TranscriptIdempotencyEntry | null>(null);
  const itemTaskKeysRef = useRef<Map<string, TranscriptIdempotencyEntry>>(new Map());
  const todoItemKeysRef = useRef<Map<string, TranscriptIdempotencyEntry>>(new Map());
  const todoAcceptChunkKeysRef = useRef<Map<string, TranscriptIdempotencyEntry>>(new Map());

  const [rawTranscript, setRawTranscript] = useState('');
  const [sourceFormat, setSourceFormat] = useState<NoteTranscriptSourceFormat>('auto');
  const [detectedFormat, setDetectedFormat] = useState<NoteTranscriptDetectedFormat>('txt');
  const [source, setSource] = useState<'deterministic' | 'ai'>('deterministic');
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [bullets, setBullets] = useState<string[]>([]);
  const [decisions, setDecisions] = useState<string[]>([]);
  const [speakers, setSpeakers] = useState<string[]>([]);
  const [actionItems, setActionItems] = useState<EditableActionItem[]>([]);

  const [visibility, setVisibility] = useState<NoteVisibility>('private');
  const [projectId, setProjectId] = useState('');
  const [notebookId, setNotebookId] = useState('');
  const [saveAsProjectDefault, setSaveAsProjectDefault] = useState(false);
  const [taskTarget, setTaskTarget] = useState<'todo' | 'project'>('todo');
  const [notebookWarning, setNotebookWarning] = useState<string | null>(null);

  const [fileError, setFileError] = useState<string | null>(null);
  const [refineError, setRefineError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [partialSavedNote, setPartialSavedNote] = useState<{
    noteId: string;
    visibility: NoteVisibility;
    notebookId: string | null;
  } | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);

  const applyDeterministicParse = (
    nextRaw: string,
    nextFormat: NoteTranscriptSourceFormat,
    nextTitleHint?: string,
  ) => {
    // Only parse inside open interactions so closed dialogs run zero transcript parsing work.
    if (!open) return;
    if (nextRaw.trim().length === 0) {
      setDetectedFormat(nextFormat === 'auto' ? 'txt' : nextFormat);
      setSource('deterministic');
      setFallbackReason(null);
      setTitle('');
      setSummary('');
      setBullets([]);
      setDecisions([]);
      setSpeakers([]);
      setActionItems([]);
      return;
    }
    const today = zonedDate(browserTimeZone(), Date.now());
    const preview = buildClientTranscriptProposalPreview({
      transcript: nextRaw,
      titleHint: nextTitleHint,
      format: nextFormat,
      today,
      language,
    });
    setDetectedFormat(preview.detectedFormat);
    setSource('deterministic');
    setFallbackReason(null);
    setTitle(preview.title);
    setSummary(preview.summary);
    setBullets(preview.bullets);
    setDecisions(preview.decisions);
    setSpeakers(preview.speakers);
    setActionItems(toEditableActionItems(preview.actionItems, seqRef));
  };

  const resetPersistenceRefs = () => {
    createdNoteRef.current = null;
    completedActionIdsRef.current = new Set();
    noteCreateKeyRef.current = null;
    projectConfirmKeyRef.current = null;
    itemTaskKeysRef.current = new Map();
    todoItemKeysRef.current = new Map();
    todoAcceptChunkKeysRef.current = new Map();
    setPartialSavedNote(null);
  };

  const proposeMutation = useMutation({
    mutationFn: async (vars: {
      sessionId: number;
      draftVersion: number;
      originSlug: string;
      originEpoch: number;
      transcript: string;
      titleHint: string | undefined;
      format: NoteTranscriptSourceFormat;
    }) => {
      const res = await clientForOrg(vars.originSlug).notes.proposeFromTranscript({
        transcript: vars.transcript,
        ...(vars.titleHint ? { titleHint: vars.titleHint } : {}),
        format: vars.format,
        timeZone: browserTimeZone(),
        language,
      });
      return { res, ...vars };
    },
    onSuccess: ({
      res,
      sessionId,
      draftVersion,
      originSlug,
      originEpoch,
    }: {
      res: NoteTranscriptProposeResult;
      sessionId: number;
      draftVersion: number;
      originSlug: string;
      originEpoch: number;
    }) => {
      if (
        sessionId !== activeSessionRef.current ||
        !isSameOrgContext(originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      // Preserve user's existing draft & edits (including AI provenance flag if already @Vy-generated) on fallback.
      if (res.source === 'deterministic') {
        setFallbackReason(res.fallbackReason ?? 'unavailable');
        setRefineError(null);
        return;
      }
      if (draftVersion !== draftVersionRef.current) return;
      setSource('ai');
      setFallbackReason(null);
      setDetectedFormat(res.proposal.detectedFormat);
      setTitle(res.proposal.title);
      setSummary(res.proposal.summary);
      setBullets(res.proposal.bullets);
      setDecisions(res.proposal.decisions);
      setSpeakers(res.proposal.speakers);
      setActionItems(toEditableActionItems(res.proposal.actionItems, seqRef));
      setRefineError(null);
      setValidationError(null);
      resetPersistenceRefs();
    },
    onError: (err: unknown, vars) => {
      if (
        vars.sessionId !== activeSessionRef.current ||
        !isSameOrgContext(vars.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== vars.originEpoch
      ) {
        return;
      }
      setRefineError(errorMessage(err));
    },
  });

  const saveMutation = useMutation({
    mutationFn: async (vars: {
      sessionId: number;
      originSlug: string;
      originEpoch: number;
      payloadTitle: string;
      payloadBody: string;
      payloadTags: string[];
      payloadVisibility: NoteVisibility;
      payloadTainted: boolean;
      payloadNotebookId: string | null;
      payloadProjectId: string | null;
      payloadTaskTarget: 'todo' | 'project';
      payloadSaveProjectDefault: boolean;
      items: EditableActionItem[];
      timeZone: string;
    }) => {
      const api = clientForOrg(vars.originSlug);
      const wasReused = createdNoteRef.current !== null;
      let savedNote = createdNoteRef.current;
      if (!savedNote) {
        const noteKeyState = resolveTranscriptIdempotencyKey(
          noteCreateKeyRef.current,
          JSON.stringify({
            sessionId: vars.sessionId,
            title: vars.payloadTitle,
            body: vars.payloadBody,
            tags: vars.payloadTags,
            visibility: vars.payloadVisibility,
            tainted: vars.payloadTainted,
            notebookId: vars.payloadNotebookId,
            projectId: vars.payloadProjectId,
          }),
        );
        noteCreateKeyRef.current = noteKeyState;
        const written = await api.notes.create({
          title: vars.payloadTitle,
          body: vars.payloadBody,
          tags: vars.payloadTags,
          visibility: vars.payloadVisibility,
          tainted: vars.payloadTainted,
          idempotencyKey: noteKeyState.key,
          ...(vars.payloadNotebookId ? { notebookId: vars.payloadNotebookId } : {}),
          ...(vars.payloadProjectId
            ? { link: { targetType: 'projects.project', targetId: vars.payloadProjectId } }
            : {}),
        });
        savedNote = {
          noteId: written.noteId,
          revision: written.revision,
          tainted: vars.payloadTainted,
          visibility: vars.payloadVisibility,
          notebookId: vars.payloadNotebookId,
          projectId: vars.payloadProjectId,
          taskTarget: vars.payloadTaskTarget,
          saveProjectDefault: vars.payloadSaveProjectDefault,
        };
        createdNoteRef.current = savedNote;
      }

      const effectiveTainted = savedNote.tainted;
      const effectiveSavedProjectId = savedNote.projectId;
      const effectiveSavedTaskTarget = savedNote.taskTarget;
      const remaining = vars.items.filter((item) => !completedActionIdsRef.current.has(item.localId));
      let newlyCreated = 0;

      if (remaining.length > 0) {
        if (effectiveSavedTaskTarget === 'project' && effectiveSavedProjectId) {
          if (effectiveTainted) {
            const proposedItems = remaining.map((item) => ({
              title: clipText(item.title, PROJECT_TASK_TITLE_MAX),
              assigneePositionId: null,
              dueOn: item.dueOn.trim() || null,
            }));
            const confirmKeyState = resolveTranscriptIdempotencyKey(
              projectConfirmKeyRef.current,
              JSON.stringify({
                noteId: savedNote.noteId,
                projectId: effectiveSavedProjectId,
                items: proposedItems,
              }),
            );
            projectConfirmKeyRef.current = confirmKeyState;
            const res = await api.projects.confirmTasksFromNote({
              noteId: savedNote.noteId,
              projectId: effectiveSavedProjectId,
              confirmed: true,
              timeZone: vars.timeZone,
              items: proposedItems,
              idempotencyKey: confirmKeyState.key,
            });
            for (const item of remaining) {
              completedActionIdsRef.current.add(item.localId);
            }
            newlyCreated = res.createdCount;
          } else {
            for (const item of remaining) {
              const cleanTitle = clipText(item.title, PROJECT_TASK_TITLE_MAX);
              const speakerTrim = item.speaker.trim();
              const dueIso = item.dueOn.trim() ? taskDueFromDay(item.dueOn.trim(), vars.timeZone) : null;
              const existingKey = itemTaskKeysRef.current.get(item.localId) ?? null;
              const itemKeyState = resolveTranscriptIdempotencyKey(
                existingKey,
                JSON.stringify({
                  noteId: savedNote.noteId,
                  projectId: effectiveSavedProjectId,
                  title: cleanTitle,
                  speaker: speakerTrim,
                  dueIso,
                }),
              );
              itemTaskKeysRef.current.set(item.localId, itemKeyState);
              const createdTask = await api.projects.createTask({
                projectId: effectiveSavedProjectId,
                title: cleanTitle,
                ...(speakerTrim ? { description: `${speakerTrim}` } : {}),
                assigneePositionId: null,
                ...(dueIso ? { due: dueIso } : {}),
                idempotencyKey: itemKeyState.key,
              });
              completedActionIdsRef.current.add(item.localId);
              newlyCreated += 1;
              await api.notes
                .linkAdd({
                  noteId: savedNote.noteId,
                  targetType: 'kernel.task',
                  targetId: createdTask.taskId,
                })
                .catch(() => undefined);
            }
          }
        } else if (effectiveTainted) {
          if (wasReused) {
            const latestNote = await Promise.resolve(api.notes.get({ noteId: savedNote.noteId })).catch(() => null);
            if (latestNote && typeof latestNote.revision === 'number' && latestNote.revision > 0) {
              savedNote = { ...savedNote, revision: latestNote.revision };
              createdNoteRef.current = savedNote;
            }
          }
          for (let offset = 0; offset < remaining.length; offset += 10) {
            const chunk = remaining.slice(offset, offset + 10);
            const chunkItems = chunk.map((item) => ({
              title: clipText(item.title, TODO_TITLE_MAX),
              details: item.speaker.trim(),
              dueOn: item.dueOn.trim() || null,
              dueTime: null,
              timeZone: vars.timeZone,
              reminder: 'auto' as const,
            }));
            const chunkId = chunk.map((item) => item.localId).join(',');
            const existingChunkKey = todoAcceptChunkKeysRef.current.get(chunkId) ?? null;
            const chunkKeyState = resolveTranscriptIdempotencyKey(
              existingChunkKey,
              JSON.stringify({
                noteId: savedNote.noteId,
                noteRevision: savedNote.revision,
                projectId: effectiveSavedProjectId,
                items: chunkItems,
              }),
            );
            todoAcceptChunkKeysRef.current.set(chunkId, chunkKeyState);
            const accepted = await api.notes.todos.acceptSuggestions({
              noteId: savedNote.noteId,
              noteRevision: savedNote.revision,
              ...(effectiveSavedProjectId
                ? { link: { targetType: 'projects.project' as const, targetId: effectiveSavedProjectId } }
                : {}),
              items: chunkItems,
              idempotencyKey: chunkKeyState.key,
            });
            for (const item of chunk) {
              completedActionIdsRef.current.add(item.localId);
            }
            newlyCreated += accepted.created;
          }
        } else {
          for (const item of remaining) {
            const cleanTitle = clipText(item.title, TODO_TITLE_MAX);
            const cleanDetails = item.speaker.trim();
            const cleanDueOn = item.dueOn.trim() || null;
            const existingTodoKey = todoItemKeysRef.current.get(item.localId) ?? null;
            const todoKeyState = resolveTranscriptIdempotencyKey(
              existingTodoKey,
              JSON.stringify({
                noteId: savedNote.noteId,
                projectId: effectiveSavedProjectId,
                title: cleanTitle,
                details: cleanDetails,
                dueOn: cleanDueOn,
                timeZone: vars.timeZone,
              }),
            );
            todoItemKeysRef.current.set(item.localId, todoKeyState);
            await api.notes.todos.create({
              title: cleanTitle,
              details: cleanDetails,
              dueOn: cleanDueOn,
              timeZone: vars.timeZone,
              sourceNoteId: savedNote.noteId,
              idempotencyKey: todoKeyState.key,
              ...(effectiveSavedProjectId
                ? { link: { targetType: 'projects.project', targetId: effectiveSavedProjectId } }
                : {}),
            });
            completedActionIdsRef.current.add(item.localId);
            newlyCreated += 1;
          }
        }
      }

      return {
        ...vars,
        payloadVisibility: savedNote.visibility,
        payloadNotebookId: savedNote.notebookId,
        payloadProjectId: savedNote.projectId,
        payloadTaskTarget: savedNote.taskTarget,
        payloadSaveProjectDefault: savedNote.saveProjectDefault,
        noteId: savedNote.noteId,
        createdCount: Math.max(newlyCreated, completedActionIdsRef.current.size),
      };
    },
    onSuccess: async (res) => {
      if (!isSameOrgContext(res.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== res.originEpoch) {
        return;
      }
      if (res.payloadSaveProjectDefault && res.payloadProjectId && res.payloadNotebookId) {
        setProjectDefaultNotebook(res.originSlug, res.payloadProjectId, res.payloadNotebookId);
      }
      await Promise.all([
        refreshNotes(),
        queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() }),
        ...(res.payloadProjectId || res.payloadTaskTarget === 'project' ? [refreshProjectQueries()] : []),
      ]);
      if (!isSameOrgContext(res.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== res.originEpoch) {
        return;
      }
      if (res.sessionId === activeSessionRef.current) {
        resetPersistenceRefs();
        onOpenChange(false);
      }
      toast(
        res.createdCount > 0
          ? t('savedToastWithTasks', { count: res.createdCount })
          : t('savedToastNoteOnly'),
        'success',
      );
      onCreated?.({
        noteId: res.noteId,
        visibility: res.payloadVisibility,
        notebookId: res.payloadNotebookId,
        projectId: res.payloadProjectId,
        createdCount: res.createdCount,
        taskTarget: res.payloadTaskTarget,
      });
    },
    onError: (err: unknown, vars) => {
      if (!isSameOrgContext(vars.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== vars.originEpoch) {
        return;
      }
      setSaveError(errorMessage(err));
      if (createdNoteRef.current) {
        void refreshNotes();
        setPartialSavedNote({
          noteId: createdNoteRef.current.noteId,
          visibility: createdNoteRef.current.visibility,
          notebookId: createdNoteRef.current.notebookId,
        });
      }
    },
    onSettled: () => {
      submittingRef.current = false;
    },
  });

  const resetPropose = proposeMutation.reset;
  const resetSave = saveMutation.reset;

  useEffect(() => {
    const slugChanged = prevSlugRef.current !== slug;
    prevSlugRef.current = slug;
    if ((open && !wasOpenRef.current) || (open && slugChanged)) {
      activeSessionRef.current += 1;
      draftVersionRef.current = 0;
      titleHintRef.current = undefined;
      submittingRef.current = false;
      createdNoteRef.current = null;
      completedActionIdsRef.current = new Set();
      noteCreateKeyRef.current = null;
      projectConfirmKeyRef.current = null;
      itemTaskKeysRef.current = new Map();
      todoItemKeysRef.current = new Map();
      todoAcceptChunkKeysRef.current = new Map();
      setPartialSavedNote(null);

      setRawTranscript('');
      setSourceFormat('auto');
      setDetectedFormat('txt');
      setSource('deterministic');
      setFallbackReason(null);
      setTitle('');
      setSummary('');
      setBullets([]);
      setDecisions([]);
      setSpeakers([]);
      setActionItems([]);
      setVisibility('private');
      setProjectId('');
      const compatible = filterTranscriptNotebooksForVisibility(notebooks, 'private');
      const initialNb =
        defaultNotebookId && compatible.some((nb) => nb.id === defaultNotebookId) ? defaultNotebookId : '';
      setNotebookId(initialNb);
      setSaveAsProjectDefault(false);
      setTaskTarget('todo');
      setNotebookWarning(null);
      setFileError(null);
      setRefineError(null);
      setValidationError(null);
      setSaveError(null);
      setSubmitAttempted(false);
      setIsDragActive(false);
      resetPropose();
      resetSave();
    } else if (!open && (wasOpenRef.current || slugChanged)) {
      activeSessionRef.current += 1;
      submittingRef.current = false;
    }
    wasOpenRef.current = open;
  }, [open, slug, notebooks, defaultNotebookId, resetPropose, resetSave]);

  const compatibleNotebooks = useMemo(
    () => filterTranscriptNotebooksForVisibility(notebooks, visibility),
    [notebooks, visibility],
  );

  const effectiveNotebookId = useMemo(
    () => (compatibleNotebooks.some((nb) => nb.id === notebookId) ? notebookId : ''),
    [compatibleNotebooks, notebookId],
  );

  const blockedReason = useMemo(
    () => resolveTranscriptBlockedReason(statusQuery.data, ai.status),
    [statusQuery.data, ai.status],
  );
  const resetOnLabel = statusQuery.data?.resetOn ? f.date(`${statusQuery.data.resetOn}T00:00:00Z`) : null;
  const blockedText = useMemo(() => {
    if (blockedReason === null) return null;
    if (blockedReason === 'budget') {
      return resetOnLabel ? t('fallback.budgetDate', { resetOn: resetOnLabel }) : t('fallback.budget');
    }
    return t(`fallback.${blockedReason}`);
  }, [blockedReason, resetOnLabel, t]);

  const fallbackBannerMessage = useMemo(() => {
    if (blockedText !== null) return blockedText;
    if (fallbackReason !== null) {
      const key = normalizeFallbackReasonKey(fallbackReason);
      if (key === 'budget' && resetOnLabel) {
        return t('fallback.budgetDate', { resetOn: resetOnLabel });
      }
      return t(`fallback.${key}`);
    }
    return null;
  }, [blockedText, fallbackReason, resetOnLabel, t]);

  const rawByteCount = useMemo(
    () => (open ? measureUtf8Bytes(rawTranscript) : 0),
    [open, rawTranscript],
  );
  const isTranscriptOverLimit = rawByteCount > NOTE_TRANSCRIPT_MAX_BYTES;
  const selectedActionItems = useMemo(
    () => actionItems.filter((item) => item.selected),
    [actionItems],
  );
  const isRefining = proposeMutation.isPending;
  const isBusy = isRefining || saveMutation.isPending;
  const noteFieldsLocked = isBusy || partialSavedNote !== null;

  const handleVisibilityChange = (nextVis: NoteVisibility) => {
    if (noteFieldsLocked) return;
    draftVersionRef.current += 1;
    setVisibility(nextVis);
    setValidationError(null);
    const nextCompatible = filterTranscriptNotebooksForVisibility(notebooks, nextVis);
    if (notebookId && !nextCompatible.some((nb) => nb.id === notebookId)) {
      setNotebookId('');
      setNotebookWarning(t('orgNotePrivateNotebookCleared'));
    } else {
      setNotebookWarning(null);
    }
  };

  const handleProjectChange = (nextProjectId: string) => {
    if (noteFieldsLocked) return;
    draftVersionRef.current += 1;
    setProjectId(nextProjectId);
    setValidationError(null);
    setNotebookWarning(null);
    if (nextProjectId) {
      setTaskTarget('project');
      const savedNb = projectNotebookPrefs[nextProjectId];
      if (savedNb && compatibleNotebooks.some((nb) => nb.id === savedNb)) {
        setNotebookId(savedNb);
        setSaveAsProjectDefault(false);
      } else {
        setSaveAsProjectDefault(false);
      }
    } else {
      setTaskTarget('todo');
      setSaveAsProjectDefault(false);
    }
  };

  const handleTranscriptTextChange = (nextRaw: string) => {
    if (noteFieldsLocked) return;
    draftVersionRef.current += 1;
    resetPersistenceRefs();
    setRawTranscript(nextRaw);
    setFileError(null);
    setRefineError(null);
    setValidationError(null);
    setSaveError(null);
    applyDeterministicParse(nextRaw, sourceFormat, titleHintRef.current);
  };

  const handleFormatChange = (nextFormat: NoteTranscriptSourceFormat) => {
    if (noteFieldsLocked) return;
    draftVersionRef.current += 1;
    resetPersistenceRefs();
    setSourceFormat(nextFormat);
    setValidationError(null);
    applyDeterministicParse(rawTranscript, nextFormat, titleHintRef.current);
  };

  const loadTranscriptFile = async (file: File) => {
    if (noteFieldsLocked) return;
    const sessionId = activeSessionRef.current;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(queryClient);
    setFileError(null);
    setValidationError(null);
    setRefineError(null);
    setSaveError(null);

    try {
      validateTranscriptUploadFile({ name: file.name, size: file.size });
    } catch (err: unknown) {
      if (err instanceof TranscriptFileValidationError) {
        if (err.code === 'UNSUPPORTED_TYPE') setFileError(t('errors.unsupportedType'));
        else if (err.code === 'EMPTY_FILE') setFileError(t('errors.emptyFile'));
        else if (err.code === 'FILE_TOO_LARGE') setFileError(t('errors.fileTooLarge'));
        else setFileError(t('errors.invalidEncoding'));
      } else {
        setFileError(errorMessage(err));
      }
      return;
    }

    try {
      const buffer = await file.arrayBuffer();
      if (
        !open ||
        sessionId !== activeSessionRef.current ||
        !isSameOrgContext(originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      const decoded = decodeTranscriptFileBytes(new Uint8Array(buffer));
      const detectedExt = transcriptFormatFromFilename(file.name) ?? 'auto';
      const titleHint = suggestTranscriptTitleFromFilename(file.name) || undefined;
      draftVersionRef.current += 1;
      resetPersistenceRefs();
      titleHintRef.current = titleHint;
      setSourceFormat(detectedExt);
      setRawTranscript(decoded);
      applyDeterministicParse(decoded, detectedExt, titleHint);
    } catch (err: unknown) {
      if (err instanceof TranscriptFileValidationError) {
        if (err.code === 'EMPTY_FILE') setFileError(t('errors.emptyFile'));
        else if (err.code === 'FILE_TOO_LARGE') setFileError(t('errors.fileTooLarge'));
        else setFileError(t('errors.invalidEncoding'));
      } else {
        setFileError(errorMessage(err));
      }
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragActive(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) void loadTranscriptFile(file);
  };

  const handleRefineWithVy = () => {
    if (noteFieldsLocked) return;
    setRefineError(null);
    setValidationError(null);
    if (rawTranscript.trim().length === 0) {
      setValidationError(t('errors.emptyTranscript'));
      textareaRef.current?.focus();
      return;
    }
    if (isTranscriptOverLimit) {
      setValidationError(t('errors.transcriptTooLong'));
      textareaRef.current?.focus();
      return;
    }
    proposeMutation.mutate({
      sessionId: activeSessionRef.current,
      draftVersion: draftVersionRef.current,
      originSlug: slug,
      originEpoch: getCacheEpoch(queryClient),
      transcript: rawTranscript,
      titleHint: titleHintRef.current,
      format: sourceFormat,
    });
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submittingRef.current || isBusy) return;
    setSubmitAttempted(true);
    setValidationError(null);
    setSaveError(null);

    if (hasInvalidDate(e.currentTarget)) {
      setValidationError(t('errors.invalidDate'));
      e.currentTarget.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus();
      return;
    }

    if (isTranscriptOverLimit) {
      setValidationError(t('errors.transcriptTooLong'));
      textareaRef.current?.focus();
      return;
    }

    const trimmedTitle = title.trim();
    const hasAnyContent =
      rawTranscript.trim().length > 0 ||
      summary.trim().length > 0 ||
      bullets.some((b) => b.trim().length > 0) ||
      decisions.some((d) => d.trim().length > 0) ||
      selectedActionItems.length > 0;

    if (!hasAnyContent) {
      setValidationError(t('errors.emptyTranscript'));
      textareaRef.current?.focus();
      return;
    }

    if (trimmedTitle.length === 0) {
      setValidationError(t('errors.titleRequired'));
      titleInputRef.current?.focus();
      return;
    }

    for (const item of selectedActionItems) {
      if (item.title.trim().length === 0) {
        setValidationError(t('errors.emptyActionTitle'));
        return;
      }
      if (item.dueOn.trim().length > 0 && !isRealCalendarDate(item.dueOn.trim())) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
    }

    const noteBody = formatTranscriptNoteMarkdown({
      summary,
      bullets,
      decisions,
      actionItems: selectedActionItems.map((item) => ({
        title: item.title.trim(),
        speaker: item.speaker.trim() || null,
        dueOn: item.dueOn.trim() || null,
      })),
      speakers,
      detectedFormat,
      language,
    }).slice(0, NOTE_BODY_MAX);

    submittingRef.current = true;
    saveMutation.mutate({
      sessionId: activeSessionRef.current,
      originSlug: slug,
      originEpoch: getCacheEpoch(queryClient),
      payloadTitle: trimmedTitle.slice(0, NOTE_TITLE_MAX),
      payloadBody: noteBody,
      payloadTags: [language === 'en' ? 'meeting' : 'hop'],
      payloadVisibility: visibility,
      payloadTainted: source === 'ai',
      payloadNotebookId: effectiveNotebookId || null,
      payloadProjectId: hasProjects && projectId ? projectId : null,
      payloadTaskTarget: hasProjects && projectId ? taskTarget : 'todo',
      payloadSaveProjectDefault: saveAsProjectDefault,
      items: selectedActionItems,
      timeZone: browserTimeZone(),
    });
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && saveMutation.isPending) return;
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={tCommon('close')}
        data-testid="note-transcript-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="min-w-0 space-y-4 text-sm">
          {/* Section 1: Transcript upload / paste */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground">{t('inputHeading')}</h3>
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="text-xs tabular-nums" data-testid="note-transcript-format-badge">
                  {t('detectedFormatBadge', { format: detectedFormat.toUpperCase() })}
                </Badge>
                <span
                  className={isTranscriptOverLimit ? 'text-xs font-medium text-destructive tabular-nums' : 'text-xs text-subtle-foreground tabular-nums'}
                  data-testid="note-transcript-bytes-usage"
                >
                  {t('bytesUsage', { used: f.number(rawByteCount), max: f.number(NOTE_TRANSCRIPT_MAX_BYTES) })}
                </span>
              </div>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (!noteFieldsLocked) setIsDragActive(true);
              }}
              onDragLeave={() => setIsDragActive(false)}
              onDrop={handleDrop}
              className={
                isDragActive
                  ? 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-primary bg-muted/50 p-3'
                  : 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/20 p-3'
              }
              data-testid="note-transcript-dropzone"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".vtt,.srt,.txt,text/vtt,text/plain"
                  tabIndex={-1}
                  aria-hidden="true"
                  aria-label={t('uploadButton')}
                  disabled={noteFieldsLocked}
                  onChange={(e) => {
                    const fSelected = e.target.files?.[0];
                    if (fSelected) void loadTranscriptFile(fSelected);
                    e.target.value = '';
                  }}
                  className="sr-only"
                  data-testid="note-transcript-file-input"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={noteFieldsLocked}
                    onClick={() => fileInputRef.current?.click()}
                    className="gap-1.5 max-md:min-h-11"
                    data-testid="note-transcript-upload-btn"
                  >
                    <ProjectIcon name="upload" className="size-3.5" />
                    <span>{t('uploadButton')}</span>
                  </Button>
                  <p className="text-xs text-muted-foreground">{t('dropHint')}</p>
                </div>
              </div>

              <div className="w-full sm:w-44">
                <Label htmlFor={`${idPrefix}-format`} className="sr-only">
                  {t('formatLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-format`}
                  value={sourceFormat}
                  disabled={noteFieldsLocked}
                  onChange={(e) => handleFormatChange(e.target.value as NoteTranscriptSourceFormat)}
                  className="w-full max-md:min-h-11"
                  data-testid="note-transcript-format-select"
                >
                  <NativeSelectOption value="auto">{t('formatAuto')}</NativeSelectOption>
                  <NativeSelectOption value="vtt">{t('formatVtt')}</NativeSelectOption>
                  <NativeSelectOption value="srt">{t('formatSrt')}</NativeSelectOption>
                  <NativeSelectOption value="txt">{t('formatTxt')}</NativeSelectOption>
                </NativeSelect>
              </div>
            </div>

            {fileError !== null && <ErrorText>{fileError}</ErrorText>}

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-raw`} className="text-xs font-medium text-foreground">
                {t('transcriptLabel')}
              </Label>
              <Textarea
                ref={textareaRef}
                id={`${idPrefix}-raw`}
                value={rawTranscript}
                rows={4}
                disabled={noteFieldsLocked}
                placeholder={t('transcriptPlaceholder')}
                aria-invalid={isTranscriptOverLimit || undefined}
                onChange={(e) => handleTranscriptTextChange(e.target.value)}
                data-testid="note-transcript-textarea"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                loading={isRefining}
                blockedReason={blockedText}
                {...(fallbackBannerMessage !== null ? { blockedReasonId: fallbackBannerId } : {})}
                disabled={saveMutation.isPending || partialSavedNote !== null}
                onClick={handleRefineWithVy}
                className="gap-1.5 max-md:min-h-11"
                data-testid="note-transcript-refine-btn"
              >
                <ProjectIcon name="sparkles" className="size-3.5" />
                <span>{isRefining ? t('refining') : t('refineWithVy')}</span>
              </AiActionButton>
            </div>

            {fallbackBannerMessage !== null && (
              <div
                id={fallbackBannerId}
                role="status"
                data-testid="note-transcript-fallback-banner"
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              >
                {fallbackBannerMessage}
              </div>
            )}
            {refineError !== null && <ErrorText>{refineError}</ErrorText>}
          </div>

          {/* Section 2: Structured Preview inside ProposalSurface */}
          <ProposalSurface
            proposed={source === 'ai'}
            className="min-w-0 space-y-4"
            data-testid="note-transcript-proposal-surface"
            data-source={source}
          >
            <CoworkerAttribution
              coworker="gm"
              title={source === 'ai' ? t('proposalTitleAi') : t('proposalTitleDeterministic')}
              badgeLabel={source === 'ai' ? t('aiBadge') : t('deterministicBadge')}
              badgeVariant={source === 'ai' ? 'proposal' : 'secondary'}
              tag={source === 'ai' ? 'ai' : null}
              source={source === 'ai' ? t('proposalSourceAi') : t('proposalSourceDeterministic')}
              labelTestId="note-transcript-coworker-label"
              badgeTestId="note-transcript-source-badge"
              sourceTestId="note-transcript-source-desc"
            />

            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-title`} className="text-xs font-medium text-foreground">
                  {t('titleLabel')}
                </Label>
                <Input
                  ref={titleInputRef}
                  id={`${idPrefix}-title`}
                  value={title}
                  maxLength={NOTE_TITLE_MAX}
                  required
                  disabled={noteFieldsLocked}
                  placeholder={t('titlePlaceholder')}
                  aria-invalid={(submitAttempted && title.trim().length === 0) || undefined}
                  onChange={(e) => {
                    draftVersionRef.current += 1;
                    setTitle(e.target.value);
                    setValidationError(null);
                  }}
                  className="max-md:min-h-11"
                  data-testid="note-transcript-title-input"
                />
              </div>

              {speakers.length > 0 && (
                <div className="space-y-1" data-testid="note-transcript-speakers">
                  <p className="text-xs font-medium text-foreground">{t('speakersLabel')}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {speakers.map((sp) => (
                      <Badge key={sp} variant="outline" className="text-xs">
                        {sp}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-summary`} className="text-xs font-medium text-foreground">
                  {t('summaryLabel')}
                </Label>
                <Textarea
                  id={`${idPrefix}-summary`}
                  value={summary}
                  maxLength={NOTE_TRANSCRIPT_SUMMARY_CHARS_MAX}
                  rows={2}
                  disabled={noteFieldsLocked}
                  placeholder={t('summaryPlaceholder')}
                  onChange={(e) => {
                    draftVersionRef.current += 1;
                    setSummary(e.target.value);
                    setValidationError(null);
                  }}
                  data-testid="note-transcript-summary-input"
                />
              </div>

              {/* Bullets */}
              <div className="space-y-1.5 border-t border-border/70 pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('bulletsLabel', { count: bullets.length })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={noteFieldsLocked || bullets.length >= NOTE_TRANSCRIPT_BULLETS_MAX}
                    onClick={() => {
                      draftVersionRef.current += 1;
                      setBullets((prev) => [...prev, '']);
                    }}
                    className="gap-1 max-md:min-h-11"
                    data-testid="note-transcript-add-bullet-btn"
                  >
                    <ProjectIcon name="plus" className="size-3.5" />
                    <span>{t('addBullet')}</span>
                  </Button>
                </div>
                {bullets.map((b, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      value={b}
                      maxLength={NOTE_TRANSCRIPT_BULLET_CHARS_MAX}
                      disabled={noteFieldsLocked}
                      placeholder={t('bulletPlaceholder')}
                      aria-label={t('bulletAria', { n: String(idx + 1) })}
                      onChange={(e) => {
                        draftVersionRef.current += 1;
                        setBullets((prev) => prev.map((entry, j) => (j === idx ? e.target.value : entry)));
                      }}
                      className="min-w-0 flex-1 max-md:min-h-11"
                      data-testid={`note-transcript-bullet-${idx}`}
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={noteFieldsLocked}
                      aria-label={t('removeBulletAria', { n: String(idx + 1) })}
                      onClick={() => {
                        draftVersionRef.current += 1;
                        setBullets((prev) => prev.filter((_, j) => j !== idx));
                      }}
                      className="shrink-0 max-md:min-h-11 max-md:min-w-11"
                    >
                      <ProjectIcon name="trash" className="size-4 text-muted-foreground" />
                    </Button>
                  </div>
                ))}
              </div>

              {/* Decisions */}
              <div className="space-y-1.5 border-t border-border/70 pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('decisionsLabel', { count: decisions.length })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={noteFieldsLocked || decisions.length >= NOTE_TRANSCRIPT_DECISIONS_MAX}
                    onClick={() => {
                      draftVersionRef.current += 1;
                      setDecisions((prev) => [...prev, '']);
                    }}
                    className="gap-1 max-md:min-h-11"
                    data-testid="note-transcript-add-decision-btn"
                  >
                    <ProjectIcon name="plus" className="size-3.5" />
                    <span>{t('addDecision')}</span>
                  </Button>
                </div>
                {decisions.map((d, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <Input
                      value={d}
                      maxLength={NOTE_TRANSCRIPT_BULLET_CHARS_MAX}
                      disabled={noteFieldsLocked}
                      placeholder={t('decisionPlaceholder')}
                      aria-label={t('decisionAria', { n: String(idx + 1) })}
                      onChange={(e) => {
                        draftVersionRef.current += 1;
                        setDecisions((prev) => prev.map((entry, j) => (j === idx ? e.target.value : entry)));
                      }}
                      className="min-w-0 flex-1 max-md:min-h-11"
                      data-testid={`note-transcript-decision-${idx}`}
                    />
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={noteFieldsLocked}
                      aria-label={t('removeDecisionAria', { n: String(idx + 1) })}
                      onClick={() => {
                        draftVersionRef.current += 1;
                        setDecisions((prev) => prev.filter((_, j) => j !== idx));
                      }}
                      className="shrink-0 max-md:min-h-11 max-md:min-w-11"
                    >
                      <ProjectIcon name="trash" className="size-4 text-muted-foreground" />
                    </Button>
                  </div>
                ))}
              </div>

              {/* Action items */}
              <div className="space-y-2 border-t border-border/70 pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('actionItemsHeading', {
                      selected: selectedActionItems.length,
                      total: actionItems.length,
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy || actionItems.length >= NOTE_TRANSCRIPT_ACTION_ITEMS_MAX}
                    onClick={() => {
                      draftVersionRef.current += 1;
                      const seq = seqRef.current;
                      seqRef.current += 1;
                      setValidationError(null);
                      setActionItems((prev) => [
                        ...prev,
                        { localId: `tr-act-${seq}`, selected: true, title: '', speaker: '', dueOn: '' },
                      ]);
                    }}
                    className="gap-1 max-md:min-h-11"
                    data-testid="note-transcript-add-action-btn"
                  >
                    <ProjectIcon name="plus" className="size-3.5" />
                    <span>{t('addActionItem')}</span>
                  </Button>
                </div>

                {actionItems.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                    {t('noActionItemsHint')}
                  </p>
                ) : (
                  <ul className="space-y-2" data-testid="note-transcript-action-list">
                    {actionItems.map((item, idx) => {
                      const isEmptyTitle =
                        submitAttempted && item.selected && item.title.trim().length === 0;
                      const alreadyDone = completedActionIdsRef.current.has(item.localId);
                      return (
                        <li
                          key={item.localId}
                          data-testid={`note-transcript-action-row-${idx}`}
                          className="space-y-2 rounded-lg border border-border bg-background p-2.5"
                        >
                          <div className="flex items-center gap-2">
                            <div className="flex shrink-0 items-center justify-center max-md:min-h-11 max-md:min-w-11">
                              <Checkbox
                                checked={item.selected}
                                disabled={isBusy || alreadyDone}
                                onCheckedChange={(checked) => {
                                  draftVersionRef.current += 1;
                                  setValidationError(null);
                                  setActionItems((prev) =>
                                    prev.map((row) =>
                                      row.localId === item.localId
                                        ? { ...row, selected: Boolean(checked) }
                                        : row,
                                    ),
                                  );
                                }}
                                aria-label={t('actionSelectAria', { n: String(idx + 1) })}
                                data-testid={`note-transcript-action-toggle-${idx}`}
                              />
                            </div>
                            <Input
                              value={item.title}
                              maxLength={NOTE_TRANSCRIPT_ACTION_TITLE_MAX}
                              disabled={isBusy || alreadyDone}
                              placeholder={t('actionTitlePlaceholder')}
                              aria-label={t('actionTitleAria', { n: String(idx + 1) })}
                              aria-invalid={isEmptyTitle || undefined}
                              onChange={(e) => {
                                draftVersionRef.current += 1;
                                setValidationError(null);
                                setActionItems((prev) =>
                                  prev.map((row) =>
                                    row.localId === item.localId ? { ...row, title: e.target.value } : row,
                                  ),
                                );
                              }}
                              className="min-w-0 flex-1 max-md:min-h-11"
                              data-testid={`note-transcript-action-title-${idx}`}
                            />
                            <Button
                              type="button"
                              size="icon"
                              variant="ghost"
                              disabled={isBusy || alreadyDone}
                              aria-label={t('removeActionAria', { n: String(idx + 1) })}
                              onClick={() => {
                                draftVersionRef.current += 1;
                                setActionItems((prev) => prev.filter((row) => row.localId !== item.localId));
                              }}
                              className="shrink-0 max-md:min-h-11 max-md:min-w-11"
                            >
                              <ProjectIcon name="trash" className="size-4 text-muted-foreground" />
                            </Button>
                          </div>

                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 sm:pl-6">
                            <Input
                              value={item.speaker}
                              maxLength={NOTE_TRANSCRIPT_SPEAKER_CHARS_MAX}
                              disabled={isBusy || alreadyDone}
                              placeholder={t('actionSpeakerPlaceholder')}
                              aria-label={t('actionSpeakerAria', { n: String(idx + 1) })}
                              onChange={(e) => {
                                draftVersionRef.current += 1;
                                setActionItems((prev) =>
                                  prev.map((row) =>
                                    row.localId === item.localId ? { ...row, speaker: e.target.value } : row,
                                  ),
                                );
                              }}
                              className="w-full max-md:min-h-11"
                              data-testid={`note-transcript-action-speaker-${idx}`}
                            />
                            <DateInput
                              value={item.dueOn}
                              disabled={isBusy || alreadyDone}
                              aria-label={t('actionDueOnAria', { n: String(idx + 1) })}
                              onChange={(next) => {
                                draftVersionRef.current += 1;
                                setValidationError(null);
                                setActionItems((prev) =>
                                  prev.map((row) =>
                                    row.localId === item.localId ? { ...row, dueOn: next } : row,
                                  ),
                                );
                              }}
                              className="w-full min-w-0"
                              inputClassName="max-md:min-h-11"
                              data-testid={`note-transcript-action-due-${idx}`}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </div>
          </ProposalSurface>

          {/* Section 3: Destination routing & Project Notebook defaults */}
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3 text-xs">
            <h3 className="text-xs font-semibold text-foreground">{t('destinationHeading')}</h3>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-visibility`} className="text-xs font-medium text-foreground">
                  {t('visibilityLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-visibility`}
                  value={visibility}
                  disabled={noteFieldsLocked}
                  onChange={(e) => handleVisibilityChange(e.target.value === 'org' ? 'org' : 'private')}
                  className="w-full max-md:min-h-11"
                  data-testid="note-transcript-visibility-select"
                >
                  <NativeSelectOption value="private">{t('visibilityPrivate')}</NativeSelectOption>
                  <NativeSelectOption value="org">{t('visibilityOrg')}</NativeSelectOption>
                </NativeSelect>
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-notebook`} className="text-xs font-medium text-foreground">
                  {t('notebookLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-notebook`}
                  value={effectiveNotebookId}
                  disabled={noteFieldsLocked}
                  onChange={(e) => {
                    draftVersionRef.current += 1;
                    setNotebookId(e.target.value);
                    setNotebookWarning(null);
                  }}
                  className="w-full max-md:min-h-11"
                  data-testid="note-transcript-notebook-select"
                >
                  <NativeSelectOption value="">{t('unfiledNotebookOption')}</NativeSelectOption>
                  {compatibleNotebooks.map((nb) => (
                    <NativeSelectOption key={nb.id} value={nb.id}>
                      {nb.stackName ? `${nb.stackName} / ${nb.name}` : nb.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {notebookWarning !== null && (
              <p className="text-xs text-muted-foreground" role="status">
                {notebookWarning}
              </p>
            )}

            {hasProjects && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor={`${idPrefix}-project`} className="text-xs font-medium text-foreground">
                    {t('projectLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-project`}
                    value={projectId}
                    disabled={noteFieldsLocked}
                    onChange={(e) => handleProjectChange(e.target.value)}
                    className="w-full max-md:min-h-11"
                    data-testid="note-transcript-project-select"
                  >
                    <NativeSelectOption value="">{t('noProjectOption')}</NativeSelectOption>
                    {openProjects.map((proj) => (
                      <NativeSelectOption key={proj.id} value={proj.id}>
                        {proj.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {projectId !== '' && selectedActionItems.length > 0 && (
                  <div className="min-w-0 space-y-1.5">
                    <Label htmlFor={`${idPrefix}-task-target`} className="text-xs font-medium text-foreground">
                      {t('taskTargetLabel')}
                    </Label>
                    <NativeSelect
                      id={`${idPrefix}-task-target`}
                      value={taskTarget}
                      disabled={noteFieldsLocked}
                      onChange={(e) => setTaskTarget(e.target.value === 'project' ? 'project' : 'todo')}
                      className="w-full max-md:min-h-11"
                      data-testid="note-transcript-task-target-select"
                    >
                      <NativeSelectOption value="project">{t('taskTargetProject')}</NativeSelectOption>
                      <NativeSelectOption value="todo">{t('taskTargetTodo')}</NativeSelectOption>
                    </NativeSelect>
                  </div>
                )}
              </div>
            )}

            {hasProjects && projectId !== '' && effectiveNotebookId !== '' && (
              <label className="flex min-h-9 cursor-pointer items-center gap-2.5 max-md:min-h-11">
                <Checkbox
                  checked={saveAsProjectDefault}
                  disabled={noteFieldsLocked}
                  onCheckedChange={(checked) => setSaveAsProjectDefault(Boolean(checked))}
                  data-testid="note-transcript-save-project-default-nb"
                />
                <span className="text-foreground">{t('setProjectDefaultNotebook')}</span>
              </label>
            )}
          </div>

          {validationError !== null && <ErrorText>{validationError}</ErrorText>}
          {saveError !== null && <ErrorText>{saveError}</ErrorText>}

          {partialSavedNote !== null && (
            <Alert className="border-warning/40 bg-warning/10 text-foreground" data-testid="note-transcript-partial-alert">
              <ProjectIcon name="alertTriangle" className="text-warning" />
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                <span>{t('errors.partialFailureHint')}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void refreshNotes();
                    onOpenChange(false);
                    onOpenNote?.(partialSavedNote.noteId, {
                      visibility: partialSavedNote.visibility,
                      notebookId: partialSavedNote.notebookId,
                    });
                  }}
                  className="max-md:min-h-11"
                  data-testid="note-transcript-open-partial-btn"
                >
                  {t('openSavedNote')}
                </Button>
              </AlertDescription>
            </Alert>
          )}

          <DialogFooter className="gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              disabled={saveMutation.isPending}
              onClick={() => onOpenChange(false)}
              className="max-md:min-h-11"
              data-testid="note-transcript-cancel-btn"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              loading={saveMutation.isPending}
              disabled={isRefining || isTranscriptOverLimit}
              className="max-md:min-h-11"
              data-testid="note-transcript-save-btn"
            >
              {saveMutation.isPending
                ? t('saving')
                : selectedActionItems.length > 0
                  ? t('saveWithTasksButton', { count: selectedActionItems.length })
                  : t('saveButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
