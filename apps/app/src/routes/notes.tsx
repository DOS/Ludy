// SPDX-License-Identifier: AGPL-3.0-only
// The notes screen (issue #1671, #3559, plan docs/plan/notes.md §3.10, docs/plan/notes-v2.md V2-4): the lists on the left (Của tôi, Dùng chung, Đã ghim,
// Lưu trữ, Thùng rác) with notebooks/stacks and a search, the open note on the right; on a narrow screen the list and the note take turns.
// The author edits the title, Markdown body and tags, which save by themselves a pause after the last keystroke against
// the revision they read (lib/note-autosave.ts; a note changed elsewhere asks to reload), and makes it private or
// shared. The lock and the word "Riêng tư" or "Dùng chung" are always beside the title. Owners and admins may pin,
// archive or delete a shared note; viewers write nothing. The server and the row policies decide; the screen only
// hides what can never succeed.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_BODY_MAX,
  NOTE_LIST_VIEWS,
  NOTE_MAX_DEPTH,
  NOTE_SELECTION_MAX_CHARS,
  addTodoLocalDays,
  formatMeetingSummaryNote,
  type EnexImportResult,
  type Note,
  type NoteAttachment,
  type NoteLink,
  type NoteLinkTargetInput,
  type NoteListView,
  type NoteSelectionTransformMode,
  type NoteSelectionTransformResult,
  type NoteSummary,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import {
  NoteAttachments,
  NoteInlineAttachmentImage,
  evictSyncedUploadedAttachments,
  isSafeNoteRasterImage,
  useNoteAttachmentUploader,
} from '../components/note-attachments.tsx';
import {
  NoteInspectorPane,
  NoteInspectorPaneEmpty,
  resolveEffectiveInspectorTab,
  type NoteInspectorTab,
} from '../components/note-inspector-pane.tsx';
import { NotebooksSidebar, wikiComboboxAriaProps } from '../components/note-notebooks.tsx';
import { NoteSelectionBar } from '../components/note-selection-bar.tsx';
import {
  NoteSelectionVyPanel,
  NoteSelectionVyTriggers,
  NoteSelectionVyUndoBar,
} from '../components/note-selection-vy.tsx';
import { NoteBreadcrumbs, NoteReparentPicker } from '../components/notes/note-breadcrumbs.tsx';
import { countOpenNoteComments } from '../components/notes/note-comments-panel.tsx';
import {
  NoteProjectEmbedCard,
  NoteTaskEmbedCard,
  NoteUnavailableEmbedCard,
} from '../components/notes/note-embed-cards.tsx';
import type { NoteEmbedPickerTab } from '../components/notes/note-embed-picker.tsx';
import { NoteSopBadge, NoteSopControlBar, type NoteSopUpdatePayload } from '../components/notes/note-sop-controls.tsx';
import { NoteSopReadReceipt } from '../components/notes/note-sop-read-receipt.tsx';
import { NoteWikiSopAdvisorTrigger } from '../components/notes/note-wiki-sop-advisor-dialog.tsx';
import { NoteSlashMenu, NoteWikilinkMenu } from '../components/note-slash-menu.tsx';
import {
  canRestoreNoteVersion,
  NewFromTemplateButton,
  NoteVersionHistoryButton,
  SaveAsTemplateButton,
} from '../components/note-templates-history.tsx';
import {
  NoteRevisionConflictBanner,
  NoteSubpageTreeList,
  NoteWikiToggle,
} from '../components/note-wiki-controls.tsx';
import { VisibilityBadge, refreshNotes } from '../components/notes-panel.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError, Spinner } from '../components/ui.tsx';
import { VoiceMicIcon } from '../components/projects/voice-mic-icon.tsx';

const LazyNoteVoiceCaptureDialog = lazy(() =>
  import('../components/notes/note-voice-capture-dialog.tsx').then((m) => ({
    default: m.NoteVoiceCaptureDialog,
  })),
);

const LazyNoteImportDialog = lazy(() =>
  import('../components/note-import-dialog.tsx').then((m) => ({
    default: m.NoteImportDialog,
  })),
);
const LazyNoteArchiveImportDialog = lazy(() =>
  import('../components/notes/note-archive-import-dialog.tsx').then((m) => ({
    default: m.NoteArchiveImportDialog,
  })),
);
const LazyNotePrintDialog = lazy(() =>
  import('../components/note-print-dialog.tsx').then((m) => ({
    default: m.NotePrintDialog,
  })),
);
const LazyNoteShareCommsDialog = lazy(() =>
  import('../components/note-share-comms-dialog.tsx').then((m) => ({
    default: m.NoteShareCommsDialog,
  })),
);
const LazyNoteShareDialog = lazy(() =>
  import('../components/note-share-dialog.tsx').then((m) => ({
    default: m.NoteShareDialog,
  })),
);
const LazyNoteEmbedPickerDialog = lazy(() =>
  import('../components/notes/note-embed-picker.tsx').then((m) => ({
    default: m.NoteEmbedPickerDialog,
  })),
);
const LazyNoteProjectKickoffDialog = lazy(() =>
  import('../components/notes/note-project-kickoff-dialog.tsx').then((m) => ({
    default: m.NoteProjectKickoffDialog,
  })),
);
const LazyNoteKnowledgeQaPanel = lazy(() =>
  import('../components/notes/note-knowledge-qa-panel.tsx').then((m) => ({
    default: m.NoteKnowledgeQaPanel,
  })),
);
const LazyNotesGovernancePanel = lazy(() =>
  import('../components/notes/note-governance-table.tsx').then((m) => ({
    default: m.NotesGovernancePanel,
  })),
);
const LazyNoteWikiAuditDialog = lazy(() =>
  import('../components/notes/note-wiki-audit-dialog.tsx').then((m) => ({
    default: m.NoteWikiAuditDialog,
  })),
);
const LazyNoteSopVyDialog = lazy(() =>
  import('../components/notes/note-sop-vy-dialog.tsx').then((m) => ({
    default: m.NoteSopVyDialog,
  })),
);
const LazyNotesMeetingsHub = lazy(() =>
  import('../components/notes-meetings-hub.tsx').then((m) => ({
    default: m.NotesMeetingsHub,
  })),
);
const LazyNotesVyOrganizerPanel = lazy(() =>
  import('../components/notes-vy-organizer.tsx').then((m) => ({
    default: m.NotesVyOrganizerPanel,
  })),
);
import { useFormat } from '../i18n/provider.tsx';
import { useAnimatedPresence } from '../lib/animated-presence.ts';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  computeCaretPopoverPosition,
  getTextareaCaretViewportCoords,
  type FloatingCaretPopoverPosition,
} from '../lib/caret-coordinates.ts';
import {
  Markdown,
  formatNoteImageMarkdown,
  insertNoteImageMarkdownBatch,
  resolveManualImageSelection,
  resolveNoteImageFocusAction,
  toggleMarkdownTaskLine,
  type CalloutVariant,
  type MarkdownEmbedBlock,
  type MarkdownImage,
  type NoteImageInsertHistory,
  type NoteImageInsertRange,
  type PendingNoteImageInsert,
  type WikiLinkResolver,
} from '../lib/markdown.tsx';
import { applyFormat, shortcutFormat, type MarkdownFormat } from '../lib/markdown-edit.ts';
import { createAutosaver, type Autosaver, type NoteValues, type SaveState } from '../lib/note-autosave.ts';
import type { NoteTocHeading } from '../lib/note-toc.ts';
import {
  insertAfterSelectionRange,
  replaceSelectionRange,
  transformSelectionDeterministic,
} from '../lib/note-selection-tools.ts';
import {
  NOTE_SLASH_COMMANDS,
  applySlashCommand,
  buildDailyNotePayload,
  filterSlashCommands,
  filterWikilinkNotes,
  findActiveSlashCommand,
  findTodayDailyNote,
  foldSearchText,
  insertNoteEmbedToken,
  todayLocalDate,
  type NoteSlashCommandId,
  type NoteSlashCommandItem,
} from '../lib/note-editor-commands.ts';
import { noteSlugFilename, notesMarkdown, saveText, singleNoteMarkdown } from '../lib/notes-export.ts';
import { isMeetingNoteStale } from '../lib/notes-meeting-bridge.ts';
import { projectsInstalled } from '../lib/projects.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import {
  NOTES_NAV_SELECT_EVENT,
  buildNotesHref,
  clearPendingNotesNav,
  notifyNotesNavSelect,
  peekPendingNotesNav,
  useNotesFocusMode,
  useNotesInspectorOpen,
  type NotesNavSelection,
} from '../lib/notes-nav-prefs.ts';
import { useScreenTitle } from '../lib/screen-title.ts';
import { toast } from '../lib/toast.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  createHoverPrefetchScheduler,
  extractNoteIdFromRowHref,
  prefetchNote,
  scheduleIdleNoteWarm,
  selectIdleWarmNoteIds,
  type HoverPrefetchScheduler,
} from '../lib/notes-prefetch.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import {
  findQueryCacheEntry,
  isSameOrgContext,
  isSameQueryCacheEntry,
  readLiveOrgSlug,
  wasObservedCacheCleared,
  type ObservedQueryEntry,
} from '../lib/notes-cache-guard.ts';
import {
  applyOptimisticArchiveToNoteList,
  applyOptimisticPinToNoteList,
  buildNoteBreadcrumbs,
  buildNotePlaceholderFromSummary,
  cleanNoteLineText,
  extractNoteEmbedIds,
  extractNoteListFilterFromKey,
  extractNoteTodoTitle,
  findActiveWikiAutocomplete,
  insertWikiLinkAt,
  listOfNote,
  looksLikePassword,
  matchesNotesBucket,
  normalizeWikiTitle,
  parseTags,
  tagCounts,
  type NotesSearch,
  type NotesViewMode,
} from '../lib/notes.ts';

const SAVE_AFTER_MS = 800;
const isConflict = (error: unknown) => (error as { code?: string } | null)?.code === 'NOTE_REVISION_CONFLICT';
const valuesOf = (note: Note): NoteValues => ({ title: note.title, body: note.body, tags: note.tags.join(', ') });

interface ActMutationContext {
  originOrg: string;
  abortedOrgSwitch: boolean;
  noteQueryKey: readonly unknown[];
  noteQueryEntry: unknown;
  prevNoteFlags: { pinned: boolean; archivedAt: string | null } | null;
  snapshots: Array<{ key: readonly unknown[]; snapshot: NoteSummary[]; entry: unknown }>;
  observedEntries: ObservedQueryEntry[];
}

interface LinkAddMutationContext {
  originOrg: string;
  noteQueryKey: readonly unknown[];
  noteQueryEntry: unknown;
  tempLinkId: string | null;
  observedEntries: ObservedQueryEntry[];
  abortedOrgSwitch: boolean;
}

interface LinkRemoveMutationContext {
  originOrg: string;
  noteQueryKey: readonly unknown[];
  noteQueryEntry: unknown;
  removedLink: NoteLink | undefined;
  removedIndex: number;
  observedEntries: ObservedQueryEntry[];
  abortedOrgSwitch: boolean;
}

// Each format's key, and its shortcut as aria-keyshortcuts names it (Ctrl, or Cmd on a Mac).
const FORMATS: ReadonlyArray<{ format: MarkdownFormat; key?: string | undefined; aria?: string | undefined }> = [
  { format: 'bold', key: 'B', aria: 'Control+B Meta+B' },
  { format: 'italic', key: 'I', aria: 'Control+I Meta+I' },
  { format: 'code', key: 'E', aria: 'Control+E Meta+E' },
  { format: 'list', key: 'Shift+8', aria: 'Control+Shift+8 Meta+Shift+8' },
  { format: 'task', key: 'Shift+9', aria: 'Control+Shift+9 Meta+Shift+9' },
  { format: 'quote' },
  { format: 'link', key: 'K', aria: 'Control+K Meta+K' },
];
const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';

type NoteEditorMode = 'write' | 'split' | 'preview';

// The open editors' savers: a download or a new-note creation first saves what they hold (#1678, #13650).
const openSavers = new Set<Autosaver>();

function flushOpenNoteSavers(): void {
  for (const saver of openSavers) {
    void saver.flush();
  }
}

function searchForNotesNavSelection(selection: NotesNavSelection, currentList: NoteListView): NotesSearch {
  if (selection.view === 'notebook' && selection.notebookId) {
    return { list: currentList, notebook: selection.notebookId };
  }
  if (selection.view === 'daily' || selection.view === 'meetings') {
    return { list: currentList, bucket: selection.view };
  }
  return { list: currentList };
}

function Editor({
  note,
  loadingBody = false,
  creatingNote = false,
  onCreatingChange,
  slug,
  role,
  currentUserId,
  back,
  focusTitle,
  focusBody = false,
  focusMode,
  inspectorOpen,
  inspectorTab,
  onToggleFocusMode,
  onOpenInspectorTab,
  onCloseInspector,
  onTag,
  onSubpageCreated,
  notebooks = [],
  linkableNotes = [],
}: {
  note: Note;
  loadingBody?: boolean | undefined;
  creatingNote?: boolean | undefined;
  onCreatingChange?: ((creating: boolean, originSlug?: string) => void) | undefined;
  slug: string;
  role: string | undefined;
  currentUserId?: string | undefined;
  back: NotesSearch;
  focusTitle: boolean;
  focusBody?: boolean;
  focusMode: boolean;
  inspectorOpen: boolean;
  inspectorTab: NoteInspectorTab;
  onToggleFocusMode: () => void;
  onOpenInspectorTab: (tab: NoteInspectorTab) => void;
  onCloseInspector: () => void;
  onTag: (tag: string) => void;
  onSubpageCreated?: ((noteId: string, targetList: NoteListView) => void) | undefined;
  notebooks?: readonly NotebookSummary[];
  linkableNotes?: readonly NoteSummary[];
}) {
  const t = useTranslations('notes');
  const common = useTranslations('common');
  const locale = useLocale();
  const f = useFormat();
  const navigate = useNavigate();
  const [values, setValues] = useState<NoteValues>(() => valuesOf(note));
  const [userEditorMode, setUserEditorMode] = useState<NoteEditorMode | null>(null);
  const [state, setState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<unknown>(null);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const [confirmShare, setConfirmShare] = useState(false);
  const [confirmMeetingRefresh, setConfirmMeetingRefresh] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);
  const [publicShareOpen, setPublicShareOpen] = useState(false);
  const [sopVyOpen, setSopVyOpen] = useState(false);
  const [kickoffDialogOpen, setKickoffDialogOpen] = useState(false);
  const [formatBarOpen, setFormatBarOpen] = useState(false);
  const [sharePopoverOpen, setSharePopoverOpen] = useState(false);
  const [docMoreOpen, setDocMoreOpen] = useState(false);
  const [reparentOpen, setReparentOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [exportingSingle, setExportingSingle] = useState(false);
  const [shareCommsState, setShareCommsState] = useState<{
    open: boolean;
    excerpt: string;
    fromSelection: boolean;
  }>({ open: false, excerpt: '', fromSelection: false });
  const [todoCreatedTitle, setTodoCreatedTitle] = useState<string | null>(null);
  const [todoLineError, setTodoLineError] = useState<string | null>(null);
  const [applyingSummary, setApplyingSummary] = useState(false);
  const [summarySyncError, setSummarySyncError] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: 0, end: 0 });
  const [vyResult, setVyResult] = useState<NoteSelectionTransformResult | null>(null);
  const [vyRange, setVyRange] = useState<{ start: number; end: number } | null>(null);
  const [vySourceBody, setVySourceBody] = useState<string | null>(null);
  const [vyUndoBody, setVyUndoBody] = useState<string | null>(null);
  const vyRequestIdRef = useRef(0);
  const latestValuesRef = useRef(values);
  latestValuesRef.current = values;
  const latestBodyRef = useRef(values.body);
  latestBodyRef.current = values.body;
  const onCreatingChangeRef = useRef(onCreatingChange);
  onCreatingChangeRef.current = onCreatingChange;
  const [wikiDismissedAt, setWikiDismissedAt] = useState<number | null>(null);
  const [wikiIndex, setWikiIndex] = useState(0);
  const [slashDismissedAt, setSlashDismissedAt] = useState<number | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [composing, setComposing] = useState(false);
  const [popoverAnchor, setPopoverAnchor] = useState<FloatingCaretPopoverPosition | null>(null);
  const [embedPicker, setEmbedPicker] = useState<{
    open: boolean;
    tab: NoteEmbedPickerTab;
    range: { start: number; end: number } | null;
  }>({ open: false, tab: 'task', range: null });
  const [creatingSubpage, setCreatingSubpage] = useState(false);
  const [navigatingToSubpage, setNavigatingToSubpage] = useState(false);
  const subpageNavFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const wikiMenuRef = useRef<HTMLDivElement>(null);
  const inspectorElRef = useRef<HTMLElement>(null);
  const inspectorPresence = useAnimatedPresence(!focusMode && inspectorOpen, inspectorElRef);
  const wikiListboxId = `note-wiki-listbox-${note.id}`;
  const slashListboxId = `note-slash-listbox-${note.id}`;
  // Bound to the note's org: a save that runs as the editor closes, after the user switched org, still goes to its own.
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const refreshNotesIfSameOrg = useCallback(
    (originOrg: string, observedEntries: readonly ObservedQueryEntry[] = []) => {
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      if (wasObservedCacheCleared(queryClient, observedEntries)) return;
      void refreshNotes();
    },
    [],
  );
  const api = useRef(clientForOrg(slug)).current;
  const saver = useRef(
    createAutosaver({
      revision: note.revision,
      delayMs: SAVE_AFTER_MS,
      save: async (revision, v) => (await api.notes.update({ noteId: note.id, revision, title: v.title, body: v.body, tags: parseTags(v.tags) })).revision,
      isConflict,
      onState: (next, error) => {
        setState(next);
        if (error !== undefined) setSaveError(error);
        if (next === 'saved') refreshNotesIfSameOrg(slug);
      },
    }),
  ).current;
  const createSubpage = useMutation({
    networkMode: 'always',
    mutationFn: () =>
      api.notes.create({
        title: t('wiki.subpageDefaultTitle'),
        visibility: note.visibility,
        ...(note.visibility === 'org' && note.editableByOrg === true ? { editableByOrg: true } : {}),
        parentNoteId: note.id,
        ...(note.notebookId ? { notebookId: note.notebookId } : {}),
      }),
    onMutate: () => {
      const originOrg = slug;
      setCreatingSubpage(true);
      onCreatingChangeRef.current?.(true, originOrg);
      void saver.flush();
      return { originOrg };
    },
    onSuccess: (done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      void refreshNotes();
      toast(t('wiki.subpageCreatedToast'), 'success');
      const targetList: NoteListView = note.visibility === 'org' ? 'shared' : 'mine';
      if (onSubpageCreated) {
        onSubpageCreated(done.noteId, targetList);
      } else {
        setNavigatingToSubpage(true);
        void Promise.resolve(
          navigate({ to: '/$slug/notes', params: { slug: originOrg }, search: { list: targetList, note: done.noteId } }),
        )
          .then(() => {
            clearTimeout(subpageNavFallbackTimerRef.current);
            subpageNavFallbackTimerRef.current = setTimeout(() => {
              setNavigatingToSubpage(false);
            }, 250);
          })
          .catch(() => {
            clearTimeout(subpageNavFallbackTimerRef.current);
            setNavigatingToSubpage(false);
          });
      }
    },
    onSettled: (_data, _err, _vars, context) => {
      setCreatingSubpage(false);
      const originOrg = context?.originOrg ?? slug;
      onCreatingChangeRef.current?.(false, originOrg);
    },
  });
  useEffect(() => () => clearTimeout(subpageNavFallbackTimerRef.current), []);
  const creating = creatingNote || creatingSubpage || createSubpage.isPending || navigatingToSubpage;
  const locked = applyingSummary || summarySyncError || loadingBody || creating;
  const orgDetail = useQuery({ ...orpc.org.get.queryOptions(), enabled: role !== undefined });
  const wholeOrgScope = orgDetail.data?.wholeOrgScope;
  const manager = role === 'owner' || role === 'admin';
  const writer = role !== undefined && role !== 'viewer';
  const mayManage = writer && (note.mine || (note.visibility === 'org' && manager));
  const inTrash = note.deletedAt !== null;
  const isCollaborativeWiki = note.visibility === 'org' && note.editableByOrg === true;
  const editable = (note.mine || isCollaborativeWiki) && writer && !inTrash;
  const canRestoreHistory = canRestoreNoteVersion({
    note,
    role,
    wholeOrgScope,
    editable,
    locked,
    saveConflictOrError: state === 'conflict' || state === 'error',
  });
  // Derive mode from live `editable` unless the member explicitly picked a mode; prevents cold-load `role === undefined` from locking the editor into preview.
  const editorMode: NoteEditorMode = editable ? (userEditorMode ?? 'write') : 'preview';
  const isPreviewOnly = editorMode === 'preview';
  const showPreview = editorMode === 'preview' || editorMode === 'split';
  const showEditor = editorMode !== 'preview';
  const canEditAuthorOnly = note.mine && writer && !inTrash;
  const canToggleWiki = note.visibility === 'org' && mayManage && !inTrash;
  const currentDepth = useMemo(() => {
    const pool = linkableNotes.some((item) => item.id === note.id)
      ? linkableNotes.map((item) => (item.id === note.id ? { ...item, parentNoteId: note.parentNoteId ?? null } : item))
      : [...linkableNotes, { id: note.id, parentNoteId: note.parentNoteId ?? null }];
    return buildNoteBreadcrumbs(note.id, pool).length;
  }, [linkableNotes, note.id, note.parentNoteId]);
  const canAddSubpage = (editable || mayManage) && !inTrash && currentDepth < NOTE_MAX_DEPTH;
  const canMakeTodo = writer && !inTrash;
  const hasProjects = projectsInstalled();
  const canShareComms = hasProjects && writer && !inTrash;
  const liveTitle = editable ? values.title : note.title;
  const liveBody = editable ? values.body : note.body;
  const liveTags = useMemo(() => (editable ? parseTags(values.tags) : note.tags), [editable, values.tags, note.tags]);

  const debouncedEmbedBody = useDebounced(liveBody, 300);
  const embedIds = useMemo(() => extractNoteEmbedIds(debouncedEmbedBody), [debouncedEmbedBody]);
  const hasEmbeds = embedIds.taskIds.length > 0 || embedIds.projectIds.length > 0;
  const embedsQuery = useQuery({
    ...orpc.notes.resolveEmbeds.queryOptions({ input: embedIds }),
    enabled: role !== undefined && hasEmbeds && (showPreview || printOpen || !editable),
    placeholderData: createOrgScopedKeepPreviousData(queryClient, slug, () => readLiveOrgSlug()),
    retry: false,
  });

  const renderResolvedEmbed = (embed: MarkdownEmbedBlock, interactive: boolean) => {
    const pendingIds = embed.embedType === 'task' ? embedIds.taskIds : embedIds.projectIds;
    const waitingDebounce = liveBody !== debouncedEmbedBody && !pendingIds.includes(embed.id);
    if (embed.embedType === 'task') {
      const tasksMap = embedsQuery.data?.tasks;
      const task = tasksMap ? (tasksMap[embed.id] ?? tasksMap[embed.id.toUpperCase()]) : undefined;
      if (task === undefined) {
        if (waitingDebounce || embedsQuery.isPending || embedsQuery.isFetching) {
          return <Skeleton className="h-16 w-full rounded-lg" data-testid="note-embed-loading" />;
        }
        return <NoteUnavailableEmbedCard />;
      }
      if (task === null) {
        return <NoteUnavailableEmbedCard />;
      }
      return <NoteTaskEmbedCard slug={slug} task={task} interactive={interactive} />;
    }
    const projectsMap = embedsQuery.data?.projects;
    const project = projectsMap ? (projectsMap[embed.id] ?? projectsMap[embed.id.toUpperCase()]) : undefined;
    if (project === undefined) {
      if (waitingDebounce || embedsQuery.isPending || embedsQuery.isFetching) {
        return <Skeleton className="h-16 w-full rounded-lg" data-testid="note-embed-loading" />;
      }
      return <NoteUnavailableEmbedCard />;
    }
    if (project === null) {
      return <NoteUnavailableEmbedCard />;
    }
    return <NoteProjectEmbedCard slug={slug} project={project} interactive={interactive} />;
  };

  const openEmbedPicker = (tab: NoteEmbedPickerTab, overrideRange?: { start: number; end: number }) => {
    if (locked) return;
    const el = bodyRef.current;
    const range = overrideRange ?? {
      start: el?.selectionStart ?? values.body.length,
      end: el?.selectionEnd ?? values.body.length,
    };
    setEmbedPicker({
      open: true,
      tab: tab === 'project' && hasProjects ? 'project' : 'task',
      range,
    });
  };

  const handlePickEmbed = (embedType: NoteEmbedPickerTab, id: string) => {
    if (locked) return;
    const el = bodyRef.current;
    const start = embedPicker.range?.start ?? el?.selectionStart ?? values.body.length;
    const end = embedPicker.range?.end ?? el?.selectionEnd ?? start;
    const next = insertNoteEmbedToken(values.body, start, end, embedType, id);
    if (next.value.length > NOTE_BODY_MAX) {
      toast(t('embeds.bodyTooLong'), 'error');
      return;
    }
    edit({ body: next.value });
    setCursorPos(next.caret);
    setSelection({ start: next.caret, end: next.caret });
    setEmbedPicker((prev) => ({ ...prev, open: false, range: null }));
    requestAnimationFrame(() => {
      const target = bodyRef.current;
      if (!target) return;
      target.focus();
      target.setSelectionRange(next.caret, next.caret);
    });
  };

  const exportSingleMd = async () => {
    if (loadingBody || exportingSingle) return;
    setExportingSingle(true);
    try {
      if (editable) {
        await saver.settle();
      }
      const md = singleNoteMarkdown(
        {
          title: liveTitle,
          body: liveBody,
          visibility: note.visibility,
          tags: liveTags,
          updatedAt: note.updatedAt,
        },
        {
          visibility: t('exportActions.visibilityLabel'),
          private: t('private'),
          shared: t('shared'),
          tags: t('export.tags'),
          updated: t('export.updated'),
          untitled: t('printDialog.untitled'),
        },
      );
      saveText(noteSlugFilename(liveTitle), md, 'text/markdown;charset=utf-8');
    } catch (error) {
      toast(errorMessage(error), 'error');
    } finally {
      setExportingSingle(false);
    }
  };

  const openPrintPreview = () => {
    if (loadingBody) return;
    if (editable) {
      void saver.flush();
    }
    setPrintOpen(true);
  };

  const openShareComms = (excerpt: string, fromSelection: boolean) => {
    if (loadingBody) return;
    setShareCommsState({ open: true, excerpt, fromSelection });
  };
  const [uploadedImages, setUploadedImages] = useState<Readonly<Record<string, NoteAttachment>>>({});
  const [pendingPaste, setPendingPaste] = useState<readonly PendingNoteImageInsert[]>([]);
  const [loadingPrintImageIds, setLoadingPrintImageIds] = useState<ReadonlySet<string>>(() => new Set());
  const imageInsertHistoryRef = useRef<NoteImageInsertHistory | null>(null);
  useEffect(() => {
    setUploadedImages({});
    setPendingPaste([]);
    setLoadingPrintImageIds(new Set());
    imageInsertHistoryRef.current = null;
  }, [note.id]);
  useEffect(() => {
    setUploadedImages((prev) => evictSyncedUploadedAttachments(prev, note.attachments));
  }, [note.attachments]);
  useEffect(() => {
    if (!printOpen) {
      setLoadingPrintImageIds((prev) => (prev.size === 0 ? prev : new Set()));
    }
  }, [printOpen]);
  const handlePrintImageLoadState = useCallback((attachmentId: string, loading: boolean) => {
    const key = attachmentId.toLowerCase();
    setLoadingPrintImageIds((prev) => {
      if (loading === prev.has(key)) return prev;
      const next = new Set(prev);
      if (loading) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const onImagesUploadedRef = useRef<
    (attachments: readonly NoteAttachment[], source: 'picker' | 'paste', range?: NoteImageInsertRange) => void
  >(() => undefined);
  const handleImageUploaded = useCallback(
    (attachments: readonly NoteAttachment[], source: 'picker' | 'paste', range?: NoteImageInsertRange) => {
      onImagesUploadedRef.current(attachments, source, range);
    },
    [],
  );
  const handleAttachmentDeleted = useCallback((attachmentId: string) => {
    const key = attachmentId.toLowerCase();
    setUploadedImages((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);
  const attachmentUploader = useNoteAttachmentUploader({
    noteId: note.id,
    slug,
    enabled: canEditAuthorOnly && !locked,
    onImageUploaded: handleImageUploaded,
  });

  const noteAttachmentsById = useMemo(() => {
    const map = new Map<string, NoteAttachment>();
    for (const att of note.attachments ?? []) {
      map.set(att.id.toLowerCase(), att);
    }
    for (const [id, att] of Object.entries(uploadedImages)) {
      if (att.noteId === note.id && !map.has(id)) {
        map.set(id, att);
      }
    }
    return map;
  }, [note.attachments, note.id, uploadedImages]);

  const renderNoteImage = useCallback(
    (image: MarkdownImage, eager = false) => {
      const att = noteAttachmentsById.get(image.attachmentId.toLowerCase());
      if (!att || !isSafeNoteRasterImage(att.contentType)) {
        return (
          <span
            data-testid="note-inline-image-unavailable"
            className="inline-flex items-center rounded border border-border bg-muted/40 px-2 py-1 text-xs text-subtle-foreground"
          >
            {image.alt || image.attachmentId}
          </span>
        );
      }
      return (
        <NoteInlineAttachmentImage
          attachment={att}
          alt={image.alt}
          slug={slug}
          eager={eager}
          onLoadStateChange={eager ? handlePrintImageLoadState : undefined}
        />
      );
    },
    [handlePrintImageLoadState, noteAttachmentsById, slug],
  );

  // Focus body immediately when opening a newly created Daily Note.
  useEffect(() => {
    if (!focusBody || loadingBody || !editable || isPreviewOnly) return;
    const el = bodyRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
    setCursorPos(end);
    setSelection({ start: end, end });
  }, [focusBody, loadingBody, editable, isPreviewOnly]);

  const wasLoadingBodyRef = useRef(loadingBody);
  // A change made elsewhere (another tab, the stream's refetch) or placeholder resolution replaces the text while nothing waits to save.
  useEffect(() => {
    const justResolvedPlaceholder = wasLoadingBodyRef.current && !loadingBody;
    wasLoadingBodyRef.current = loadingBody;
    if (saver.dirty() || saver.busy()) return;
    if (!justResolvedPlaceholder && note.revision === saver.revision()) return;
    const nextValues = valuesOf(note);
    saver.reset(note.revision);
    latestValuesRef.current = nextValues;
    latestBodyRef.current = nextValues.body;
    imageInsertHistoryRef.current = null;
    setValues(nextValues);
    setSummarySyncError(false);
  }, [note, saver, loadingBody]);
  // Leaving the note (another note, the list, another screen) or the page saves what waits.
  useEffect(() => {
    const away = () => {
      if (document.visibilityState === 'hidden') void saver.flush();
    };
    const leave = () => void saver.flush();
    document.addEventListener('visibilitychange', away);
    window.addEventListener('pagehide', leave);
    openSavers.add(saver);
    return () => {
      openSavers.delete(saver);
      document.removeEventListener('visibilitychange', away);
      window.removeEventListener('pagehide', leave);
      void saver.flush();
      saver.dispose();
    };
  }, [saver]);

  const invalidateSelectionVy = () => {
    vyRequestIdRef.current += 1;
    setVyResult(null);
    setVyRange(null);
    setVySourceBody(null);
  };

  const edit = (patch: Partial<NoteValues>, options?: { keepImageInsertHistory?: boolean }) => {
    if (locked) return;
    if (patch.body !== undefined) {
      invalidateSelectionVy();
      if (!options?.keepImageInsertHistory) {
        imageInsertHistoryRef.current = null;
      }
    }
    const next = { ...latestValuesRef.current, ...patch };
    latestValuesRef.current = next;
    if (patch.body !== undefined) {
      latestBodyRef.current = next.body;
    }
    setValues(next);
    saver.edit(next);
  };
  const insertImageMarkdownBatchAt = (items: readonly PendingNoteImageInsert[], fromPaste: boolean) => {
    if (!editable || locked || items.length === 0) return;
    const body = latestBodyRef.current;
    const el = bodyRef.current;
    const isFocused = el !== null && (typeof document === 'undefined' || document.activeElement === el);
    const domSelection =
      el !== null
        ? { start: el.selectionStart ?? body.length, end: el.selectionEnd ?? el.selectionStart ?? body.length }
        : null;
    const liveSelection = resolveManualImageSelection(el !== null, isFocused, domSelection, fromPaste);
    const priorHistory =
      fromPaste && imageInsertHistoryRef.current?.resultBody === body ? imageInsertHistoryRef.current : null;
    const result = insertNoteImageMarkdownBatch(body, items, liveSelection, NOTE_BODY_MAX, priorHistory);
    if (result.overflowed) {
      toast(t('embeds.bodyTooLong'), 'error');
    }
    if (!result.inserted) return;
    imageInsertHistoryRef.current = fromPaste ? result.history : null;
    edit({ body: result.value }, { keepImageInsertHistory: fromPaste });
    setCursorPos(result.caret);
    setSelection({ start: result.caret, end: result.caret });
    requestAnimationFrame(() => {
      const target = bodyRef.current;
      if (!target) return;
      const editorFocused = typeof document !== 'undefined' && document.activeElement === target;
      const focusAction = resolveNoteImageFocusAction(fromPaste, editorFocused);
      if (focusAction === 'skip') return;
      if (focusAction === 'focus-and-select') {
        target.focus();
      }
      target.setSelectionRange(result.caret, result.caret);
    });
  };
  const insertImageMarkdownAt = (markdown: string, preferredRange?: NoteImageInsertRange, fromPaste = false) => {
    insertImageMarkdownBatchAt([preferredRange ? { markdown, range: preferredRange } : { markdown }], fromPaste);
  };
  onImagesUploadedRef.current = (attachments, source, range) => {
    const raster = attachments.filter((att) => att.noteId === note.id && isSafeNoteRasterImage(att.contentType));
    if (raster.length === 0) return;
    const serverIds = new Set((note.attachments ?? []).map((att) => att.id.toLowerCase()));
    setUploadedImages((prev) => {
      let next: Record<string, NoteAttachment> | null = null;
      for (const att of raster) {
        const key = att.id.toLowerCase();
        if (serverIds.has(key)) continue;
        next ??= { ...prev };
        next[key] = att;
      }
      return next ?? prev;
    });
    if (source === 'paste' && editable) {
      const markdown = raster.map(formatNoteImageMarkdown).join('\n');
      if (locked) {
        setPendingPaste((prev) => [...prev, range ? { markdown, range } : { markdown }]);
      } else {
        insertImageMarkdownAt(markdown, range, true);
      }
    }
  };
  const insertImageMarkdownBatchAtRef = useRef(insertImageMarkdownBatchAt);
  insertImageMarkdownBatchAtRef.current = insertImageMarkdownBatchAt;
  useEffect(() => {
    if (!editable || locked || pendingPaste.length === 0) return;
    const queued = pendingPaste;
    setPendingPaste([]);
    insertImageMarkdownBatchAtRef.current(queued, true);
  }, [editable, locked, pendingPaste]);
  const handleInsertAttachmentImage = (attachment: NoteAttachment) => {
    if (!editable || locked || attachment.noteId !== note.id || !isSafeNoteRasterImage(attachment.contentType)) return;
    insertImageMarkdownAt(formatNoteImageMarkdown(attachment));
  };
  const syncSelection = (el: HTMLTextAreaElement) => {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;
    setCursorPos(start);
    setSelection((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  };

  // The toolbar and its shortcuts (#1739, #7872): Markdown at the cursor, the selection kept where the member expects it.
  const format = (kind: MarkdownFormat) => {
    if (locked) return;
    const el = bodyRef.current;
    if (!el) return;
    const next = applyFormat({ value: values.body, start: el.selectionStart, end: el.selectionEnd }, kind);
    // A value set from code is not held to the textarea's maxLength; the server would refuse a longer body.
    if (next.value.length > NOTE_BODY_MAX) return;
    edit({ body: next.value });
    setCursorPos(next.start);
    setSelection({ start: next.start, end: next.end });
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(next.start, next.end);
    });
  };
  const todayIso = todayLocalDate(browserTimeZone());

  // The server's copy, read again whatever the cache holds, replaces the text (after a conflict).
  const reload = async () => {
    const originOrg = slug;
    if (!isSameOrgContext(originOrg, activeSlugRef)) return;
    setReloadingLatest(true);
    try {
      const fresh = await queryClient.fetchQuery({ ...orpc.notes.get.queryOptions({ input: { noteId: note.id } }), staleTime: 0 });
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      const nextValues = valuesOf(fresh);
      saver.reset(fresh.revision);
      latestValuesRef.current = nextValues;
      latestBodyRef.current = nextValues.body;
      imageInsertHistoryRef.current = null;
      setValues(nextValues);
      setSummarySyncError(false);
      invalidateSelectionVy();
      setVyUndoBody(null);
    } finally {
      setReloadingLatest(false);
    }
  };

  const act = useMutation({
    mutationFn: async (action: 'pin' | 'unpin' | 'archive' | 'restore' | 'delete' | 'share' | 'unshare') => {
      const ref = { noteId: note.id };
      if (action === 'share' || action === 'unshare') {
        // Sharing moves the revision on: the text waiting to save goes first, so the two never conflict.
        await saver.settle();
        return api.notes.setVisibility({ ...ref, visibility: action === 'share' ? 'org' : 'private' });
      }
      return api.notes[action](ref);
    },
    onMutate: async (action): Promise<ActMutationContext> => {
      const originOrg = slug;
      const noteQueryKey = orpc.notes.get.queryOptions({ input: { noteId: note.id } }).queryKey;
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          abortedOrgSwitch: true,
          noteQueryKey,
          noteQueryEntry: null,
          prevNoteFlags: null,
          snapshots: [],
          observedEntries: [],
        };
      }
      if (action !== 'pin' && action !== 'unpin' && action !== 'archive') {
        const noteQueryEntry = findQueryCacheEntry(queryClient, noteQueryKey);
        const prevNote = queryClient.getQueryData<Note>(noteQueryKey);
        return {
          originOrg,
          abortedOrgSwitch: false,
          noteQueryKey,
          noteQueryEntry,
          prevNoteFlags: null,
          snapshots: [],
          observedEntries: noteQueryEntry && prevNote !== undefined ? [{ key: noteQueryKey, entry: noteQueryEntry }] : [],
        };
      }
      const listKey = orpc.notes.list.key();
      const searchKey = orpc.notes.search.key();
      await Promise.all([
        queryClient.cancelQueries({ queryKey: noteQueryKey, exact: true }),
        queryClient.cancelQueries({ queryKey: listKey }),
        queryClient.cancelQueries({ queryKey: searchKey }),
      ]);
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          abortedOrgSwitch: true,
          noteQueryKey,
          noteQueryEntry: null,
          prevNoteFlags: null,
          snapshots: [],
          observedEntries: [],
        };
      }

      const noteQueryEntry = findQueryCacheEntry(queryClient, noteQueryKey);
      const prevNote = queryClient.getQueryData<Note>(noteQueryKey);
      const prevNoteFlags =
        prevNote && prevNote.id === note.id
          ? { pinned: prevNote.pinned, archivedAt: prevNote.archivedAt }
          : null;
      const observedEntries: ObservedQueryEntry[] = [];
      if (noteQueryEntry && prevNote !== undefined) {
        observedEntries.push({ key: noteQueryKey, entry: noteQueryEntry });
      }

      const snapshots: Array<{ key: readonly unknown[]; snapshot: NoteSummary[]; entry: unknown }> = [];
      const { body: _body, links, attachments: _attachments, ...noteSummaryBase } = note;
      const filterContext = { notebooks, links, todayIso };

      if (action === 'pin' || action === 'unpin') {
        const nextPinned = action === 'pin';
        const summaryPatch: NoteSummary = { ...noteSummaryBase, pinned: nextPinned };
        if (prevNoteFlags) {
          queryClient.setQueryData<Note>(noteQueryKey, (old) =>
            old && old.id === note.id ? { ...old, pinned: nextPinned } : old,
          );
        }
        for (const [key, old] of queryClient.getQueriesData<NoteSummary[]>({ queryKey: listKey })) {
          if (!old) continue;
          const entry = findQueryCacheEntry(queryClient, key);
          if (entry) observedEntries.push({ key, entry });
          const filter = extractNoteListFilterFromKey(key);
          const next = applyOptimisticPinToNoteList(old, summaryPatch, nextPinned, filter, filterContext);
          if (next === old) continue;
          snapshots.push({ key, snapshot: old, entry });
          queryClient.setQueryData<NoteSummary[]>(key, (current) =>
            current === undefined
              ? undefined
              : applyOptimisticPinToNoteList(current, summaryPatch, nextPinned, filter, filterContext),
          );
        }
        for (const [key, old] of queryClient.getQueriesData<NoteSummary[]>({ queryKey: searchKey })) {
          if (!old) continue;
          const entry = findQueryCacheEntry(queryClient, key);
          if (entry) observedEntries.push({ key, entry });
          const next = applyOptimisticPinToNoteList(old, summaryPatch, nextPinned);
          if (next === old) continue;
          snapshots.push({ key, snapshot: old, entry });
          queryClient.setQueryData<NoteSummary[]>(key, (current) =>
            current === undefined ? undefined : applyOptimisticPinToNoteList(current, summaryPatch, nextPinned),
          );
        }
      } else {
        const archivedAt = new Date().toISOString();
        const summaryPatch: NoteSummary = { ...noteSummaryBase, archivedAt, pinned: false };
        if (prevNoteFlags) {
          queryClient.setQueryData<Note>(noteQueryKey, (old) =>
            old && old.id === note.id ? { ...old, archivedAt, pinned: false } : old,
          );
        }
        for (const [key, old] of queryClient.getQueriesData<NoteSummary[]>({ queryKey: listKey })) {
          if (!old) continue;
          const entry = findQueryCacheEntry(queryClient, key);
          if (entry) observedEntries.push({ key, entry });
          const filter = extractNoteListFilterFromKey(key);
          const next = applyOptimisticArchiveToNoteList(old, summaryPatch, archivedAt, filter, filterContext);
          if (next === old) continue;
          snapshots.push({ key, snapshot: old, entry });
          queryClient.setQueryData<NoteSummary[]>(key, (current) =>
            current === undefined
              ? undefined
              : applyOptimisticArchiveToNoteList(current, summaryPatch, archivedAt, filter, filterContext),
          );
        }
        for (const [key, old] of queryClient.getQueriesData<NoteSummary[]>({ queryKey: searchKey })) {
          if (!old) continue;
          const entry = findQueryCacheEntry(queryClient, key);
          if (entry) observedEntries.push({ key, entry });
          if (!old.some((item) => item.id === note.id)) continue;
          snapshots.push({ key, snapshot: old, entry });
          queryClient.setQueryData<NoteSummary[]>(key, (current) =>
            current === undefined ? undefined : current.filter((item) => item.id !== note.id),
          );
        }
      }

      return {
        originOrg,
        abortedOrgSwitch: false,
        noteQueryKey,
        noteQueryEntry,
        prevNoteFlags,
        snapshots,
        observedEntries,
      };
    },
    onError: (err, _action, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (context?.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) {
        return;
      }
      if (context && wasObservedCacheCleared(queryClient, context.observedEntries)) {
        return;
      }
      if (
        context?.noteQueryKey &&
        context.prevNoteFlags &&
        isSameQueryCacheEntry(queryClient, context.noteQueryKey, context.noteQueryEntry)
      ) {
        const { pinned, archivedAt } = context.prevNoteFlags;
        queryClient.setQueryData<Note>(context.noteQueryKey, (old) =>
          old && old.id === note.id ? { ...old, pinned, archivedAt } : old,
        );
      }
      for (const { key, snapshot, entry } of context?.snapshots ?? []) {
        if (!isSameQueryCacheEntry(queryClient, key, entry)) continue;
        queryClient.setQueryData<NoteSummary[]>(key, (old) => (old === undefined ? undefined : snapshot));
      }
      refreshNotesIfSameOrg(originOrg, context?.observedEntries);
      toast(errorMessage(err), 'error');
    },
    onSuccess: (done, action, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (context?.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) {
        return;
      }
      if (context && wasObservedCacheCleared(queryClient, context.observedEntries)) {
        return;
      }
      setConfirmShare(false);
      if (action === 'share' || action === 'unshare') saver.setRevision(done.revision);
      refreshNotesIfSameOrg(originOrg, context?.observedEntries);
      if (action === 'delete' || action === 'archive') {
        const going = navigate({ to: '/$slug/notes', params: { slug: originOrg }, search: back });
        // Undo (DESIGN.md §4.5, #2003) reverses only the state this action set. Restore clears the archive and the trash
        // at once, so the other one, as the note has it when the undo runs, is set again: a note archived before it went
        // to the trash goes back to the archive, and one moved to the trash after it was archived stays there.
        const ref = { noteId: note.id };
        const undo = async () => {
          let keep: 'archive' | 'delete' | null = null;
          try {
            const now = await api.notes.get(ref);
            keep = action === 'delete' ? (now.archivedAt !== null ? 'archive' : null) : now.deletedAt !== null ? 'delete' : null;
            await api.notes.restore(ref);
          } catch (error) {
            if (isSameOrgContext(originOrg, activeSlugRef)) {
              toast(common('undoFailed', { reason: errorMessage(error) }), 'error');
              void refreshNotes();
            }
            return;
          }
          try {
            if (keep) await api.notes[keep](ref);
            if (isSameOrgContext(originOrg, activeSlugRef)) {
              toast(t('undoneToast'));
            }
          } catch (error) {
            if (isSameOrgContext(originOrg, activeSlugRef)) {
              toast(t('undonePartly', { reason: errorMessage(error) }), 'error');
            }
          } finally {
            if (isSameOrgContext(originOrg, activeSlugRef)) {
              void refreshNotes();
            }
          }
        };
        toast(action === 'archive' ? t('archivedToast') : t('deletedToast'), 'success', { holdUntil: going, action: { label: common('undo'), run: () => void undo() } });
      }
    },
  });
  const blocked = act.isPending || state === 'saving' || locked;
  const showActionSpinner =
    act.isPending && act.variables !== 'pin' && act.variables !== 'unpin' && act.variables !== 'archive';
  const wikiToggle = useMutation({
    mutationFn: async (nextEditableByOrg: boolean) => {
      if (editable) await saver.settle();
      if (saver.dirty()) throw new Error(t('conflict'));
      return api.notes.update({ noteId: note.id, revision: saver.revision(), editableByOrg: nextEditableByOrg });
    },
    onMutate: () => ({ originOrg: slug }),
    onSuccess: (done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      saver.setRevision(done.revision);
      void refreshNotes();
    },
  });
  const sopUpdate = useMutation({
    mutationFn: async (payload: NoteSopUpdatePayload) => {
      if (editable) await saver.settle();
      if (saver.dirty()) throw new Error(t('conflict'));
      return api.notes.setSopStatus({
        noteId: note.id,
        expectedRevision: saver.revision(),
        docKind: payload.docKind,
        ...(payload.sopStatus !== undefined ? { sopStatus: payload.sopStatus } : {}),
        ...(payload.reviewDueOn !== undefined ? { reviewDueOn: payload.reviewDueOn } : {}),
        ...(payload.signoffNote !== undefined ? { signoffNote: payload.signoffNote } : {}),
      });
    },
    onMutate: () => ({ originOrg: slug }),
    onSuccess: (done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      saver.setRevision(done.revision);
      void refreshNotes();
    },
  });
  const headingIdPrefix = `note-heading-${note.id}`;
  const handleJumpToHeading = (heading: NoteTocHeading) => {
    if (typeof document !== 'undefined') {
      const targetEl = document.getElementById(heading.id);
      if (targetEl && typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        if ((!editable || !showEditor) && typeof targetEl.focus === 'function') {
          targetEl.focus({ preventScroll: true });
        }
      }
    }
    const el = bodyRef.current;
    if (editable && showEditor && el) {
      el.focus();
      const pos = Math.min(heading.charOffset, el.value.length);
      el.setSelectionRange(pos, pos);
      setCursorPos(pos);
      setSelection({ start: pos, end: pos });
      const totalLines = Math.max(1, el.value.split('\n').length);
      el.scrollTop = Math.floor((heading.lineIndex / totalLines) * el.scrollHeight);
    }
  };
  const reparentNote = useMutation({
    mutationFn: async (nextParentNoteId: string | null) => {
      if (editable) {
        await saver.settle();
        if (saver.dirty()) throw new Error(t('conflict'));
      }
      return api.notes.update({ noteId: note.id, revision: saver.revision(), parentNoteId: nextParentNoteId });
    },
    onMutate: () => ({ originOrg: slug }),
    onSuccess: (done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      saver.setRevision(done.revision);
      setReparentOpen(false);
      void refreshNotes();
      toast(t('wiki.reparentSuccessToast'), 'success');
    },
  });
  const notebookAssign = useMutation({
    mutationFn: async (nextNotebookId: string | null) => {
      await saver.settle();
      if (saver.dirty()) throw new Error(t('conflict'));
      return api.notes.update({ noteId: note.id, revision: saver.revision(), notebookId: nextNotebookId });
    },
    onMutate: () => ({ originOrg: slug }),
    onSuccess: (done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      saver.setRevision(done.revision);
      void refreshNotes();
    },
  });
  const assignedNotebook = note.notebookId ? notebooks.find((b) => b.id === note.notebookId) : undefined;
  const inPrivateNotebook = note.visibility === 'private' && assignedNotebook?.visibility === 'private';

  const openLinkedTodos = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: { view: 'open', limit: 200 } }),
    enabled: canMakeTodo && (showPreview || Boolean(note.sourceMeetingId)),
  });
  const commentsCountQuery = useQuery({
    ...orpc.notes.comments.list.queryOptions({ input: { noteId: note.id } }),
    enabled: !inTrash && note.visibility === 'org' && writer,
  });
  const openCommentCount = useMemo(
    () => (commentsCountQuery.data ? countOpenNoteComments(commentsCountQuery.data) : 0),
    [commentsCountQuery.data],
  );
  const doneLinkedTodos = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: { view: 'done', limit: 200 } }),
    enabled: canMakeTodo && showPreview,
  });
  const meetingsOn = meetingsInstalled();
  const sourceMeetingQuery = useQuery({
    ...orpc.meetings.get.queryOptions({ input: { meetingId: note.sourceMeetingId ?? '' } }),
    enabled: Boolean(note.sourceMeetingId) && meetingsOn && !inTrash,
    retry: false,
    staleTime: 60_000,
  });
  const sourceMeetingResultsQuery = useQuery({
    ...orpc.meetings.results.get.queryOptions({ input: { meetingId: note.sourceMeetingId ?? '' } }),
    enabled: Boolean(note.sourceMeetingId) && note.sourceKind === 'summary' && meetingsOn && !inTrash,
    retry: false,
    staleTime: 60_000,
  });
  const sourceMeetingChaptersQuery = useQuery({
    ...orpc.meetings.results.chaptersGet.queryOptions({ input: { meetingId: note.sourceMeetingId ?? '' } }),
    enabled: Boolean(note.sourceMeetingId) && note.sourceKind === 'summary' && meetingsOn && !inTrash,
    retry: false,
    staleTime: 60_000,
  });
  const meetingTodoCount = useMemo(() => {
    if (!note.sourceMeetingId) return 0;
    return (openLinkedTodos.data ?? []).filter((item) => item.sourceMeetingId === note.sourceMeetingId).length;
  }, [openLinkedTodos.data, note.sourceMeetingId]);
  const expectedMeetingBodies = useMemo(() => {
    if (
      note.sourceKind !== 'summary' ||
      !sourceMeetingQuery.data ||
      !sourceMeetingResultsQuery.data ||
      sourceMeetingChaptersQuery.isPending
    ) {
      return null;
    }
    const res = sourceMeetingResultsQuery.data;
    const publishedChapters = (sourceMeetingChaptersQuery.data?.published ?? []).map((ch) => ({
      title: ch.title,
      startMs: typeof ch.startSeconds === 'number' ? ch.startSeconds * 1000 : null,
    }));
    const published =
      res.published &&
      (res.published.summary.trim() !== '' ||
        res.published.decisions.some((d) => d.trim() !== '') ||
        publishedChapters.length > 0)
        ? res.published
        : null;
    if (!published) return null;
    const eligibleItems = res.items
      .filter((item) => item.stage === 'published')
      .map((item) => ({
        title: item.title,
        dueOn: item.whenDate,
        ownerName: item.who.trim() || null,
      }));
    const candidates: string[] = [];
    for (const lang of ['vi', 'en'] as const) {
      const withHeldAt = formatMeetingSummaryNote({
        meetingTitle: sourceMeetingQuery.data.title,
        summary: published.summary,
        decisions: published.decisions,
        heldAt: sourceMeetingQuery.data.startedAt ?? sourceMeetingQuery.data.createdAt,
        actionItems: eligibleItems,
        locale: lang,
        ...(publishedChapters.length > 0 ? { chapters: publishedChapters } : {}),
      });
      const withoutHeldAt = formatMeetingSummaryNote({
        meetingTitle: sourceMeetingQuery.data.title,
        summary: published.summary,
        decisions: published.decisions,
        actionItems: eligibleItems,
        locale: lang,
        ...(publishedChapters.length > 0 ? { chapters: publishedChapters } : {}),
      });
      if (withHeldAt?.body) candidates.push(withHeldAt.body);
      if (withoutHeldAt?.body) candidates.push(withoutHeldAt.body);
    }
    return candidates;
  }, [
    note.sourceKind,
    sourceMeetingQuery.data,
    sourceMeetingResultsQuery.data,
    sourceMeetingChaptersQuery.data,
    sourceMeetingChaptersQuery.isPending,
  ]);
  const meetingNoteStale = useMemo(() => {
    if (!expectedMeetingBodies || expectedMeetingBodies.length === 0) return false;
    const currentBody = editable ? values.body : note.body;
    return expectedMeetingBodies.every((candidate) => isMeetingNoteStale(currentBody, candidate));
  }, [expectedMeetingBodies, editable, values.body, note.body]);
  const linkedTodosByTitle = useMemo(() => {
    const map = new Map<string, { id: string; status: 'open' | 'done' }>();
    for (const item of openLinkedTodos.data ?? []) {
      if (item.sourceNoteId !== note.id || item.status !== 'open') continue;
      const key = foldSearchText(cleanNoteLineText(item.title));
      if (key && !map.has(key)) map.set(key, { id: item.id, status: 'open' });
    }
    for (const item of doneLinkedTodos.data ?? []) {
      if (item.sourceNoteId !== note.id || item.status !== 'done') continue;
      const key = foldSearchText(cleanNoteLineText(item.title));
      if (key && !map.has(key)) map.set(key, { id: item.id, status: 'done' });
    }
    return map;
  }, [openLinkedTodos.data, doneLinkedTodos.data, note.id]);

  const calloutLabels = useMemo<Record<CalloutVariant, string>>(
    () => ({
      note: t('callouts.note'),
      tip: t('callouts.tip'),
      important: t('callouts.important'),
      warning: t('callouts.warning'),
    }),
    [t],
  );

  const isTaskSynced = (rawLine: string): boolean => {
    const key = foldSearchText(cleanNoteLineText(rawLine));
    return key !== '' && linkedTodosByTitle.has(key);
  };

  const toggleTask = (lineIndex: number, nextChecked: boolean) => {
    if (locked || state === 'conflict') return;
    const rawLine = values.body.replace(/\r\n?/g, '\n').split('\n')[lineIndex] ?? '';
    const nextBody = toggleMarkdownTaskLine(values.body, lineIndex, nextChecked);
    if (nextBody === null) return;
    const next = { ...values, body: nextBody };
    invalidateSelectionVy();
    setVyUndoBody(null);
    latestBodyRef.current = next.body;
    setValues(next);
    saver.edit(next);
    void saver.flush();

    const key = foldSearchText(cleanNoteLineText(rawLine));
    const linked = key ? linkedTodosByTitle.get(key) : undefined;
    if (!linked) return;
    const originOrg = slug;
    if (nextChecked && linked.status === 'open') {
      void api.notes.todos
        .complete({ todoId: linked.id })
        .then(() => {
          if (isSameOrgContext(originOrg, activeSlugRef)) {
            void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
          }
        })
        .catch((err) => {
          if (isSameOrgContext(originOrg, activeSlugRef)) {
            toast(t('syncedTodoError', { reason: errorMessage(err) }), 'error');
          }
        });
    } else if (!nextChecked && linked.status === 'done') {
      void api.notes.todos
        .reopen({ todoId: linked.id })
        .then(() => {
          if (isSameOrgContext(originOrg, activeSlugRef)) {
            void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
          }
        })
        .catch((err) => {
          if (isSameOrgContext(originOrg, activeSlugRef)) {
            toast(t('syncedTodoError', { reason: errorMessage(err) }), 'error');
          }
        });
    }
  };

  const slashCommands = useMemo<NoteSlashCommandItem[]>(
    () =>
      NOTE_SLASH_COMMANDS.filter((spec) => spec.id !== 'embedProject' || hasProjects).map((spec) => ({
        ...spec,
        label: t(`slashMenu.commands.${spec.id}.label`),
        description: t(`slashMenu.commands.${spec.id}.description`),
      })),
    [t, hasProjects],
  );
  const slashMatch = editable && showEditor && !locked && !composing ? findActiveSlashCommand(values.body, cursorPos) : null;
  const slashOpen = slashMatch !== null && slashDismissedAt !== slashMatch.from ? slashMatch : null;
  const slashFiltered = useMemo(
    () => (slashOpen ? filterSlashCommands(slashOpen.query, slashCommands) : []),
    [slashOpen, slashCommands],
  );
  const safeSlashIndex = slashFiltered.length === 0 ? 0 : Math.min(slashIndex, slashFiltered.length - 1);

  const pickSlashCommand = (commandId: NoteSlashCommandId) => {
    if (!slashOpen || locked) return;
    if (commandId === 'embedTask' || commandId === 'embedProject') {
      const next = applySlashCommand(values.body, slashOpen.from, cursorPos, commandId);
      edit({ body: next.value });
      setCursorPos(next.caret);
      setSelection({ start: next.caret, end: next.caret });
      setSlashDismissedAt(null);
      setSlashIndex(0);
      openEmbedPicker(commandId === 'embedProject' ? 'project' : 'task', { start: next.caret, end: next.caret });
      return;
    }
    const next = applySlashCommand(values.body, slashOpen.from, cursorPos, commandId, {
      tableCol1: t('slashMenu.tableCol1'),
      tableCol2: t('slashMenu.tableCol2'),
      today: todayLocalDate(browserTimeZone()),
      locale: locale.startsWith('en') ? 'en' : 'vi',
    });
    if (next.value.length > NOTE_BODY_MAX) return;
    edit({ body: next.value });
    setCursorPos(next.caret);
    setSelection({ start: next.caret, end: next.caret });
    setSlashDismissedAt(null);
    setSlashIndex(0);
    if (commandId === 'wikilink') {
      setWikiDismissedAt(null);
      setWikiIndex(0);
    }
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };

  const autocompletePool = useMemo(
    () => linkableNotes.filter((n) => n.id !== note.id && n.deletedAt === null),
    [linkableNotes, note.id],
  );
  // Counts the open note too: a title it shares with the picked note needs the [[id|Title]] form to resolve.
  const wikiTitleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of [note, ...autocompletePool]) {
      const k = normalizeWikiTitle(c.title);
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    return counts;
  }, [autocompletePool, note]);
  const wikiMatch = editable && showEditor && !locked && !composing ? findActiveWikiAutocomplete(values.body, cursorPos) : null;
  const wikiOpen = wikiMatch !== null && wikiDismissedAt !== wikiMatch.from ? wikiMatch : null;
  const wikiFiltered = useMemo(() => {
    if (!wikiOpen) return [];
    return filterWikilinkNotes(autocompletePool, wikiOpen.query, 8);
  }, [autocompletePool, wikiOpen]);
  const safeWikiIndex = wikiFiltered.length === 0 ? 0 : Math.min(wikiIndex, wikiFiltered.length - 1);

  const activeAnchorKind: 'slash' | 'wiki' | null =
    wikiOpen !== null ? 'wiki' : slashOpen !== null ? 'slash' : null;
  const activeAnchorFrom = wikiOpen?.from ?? slashOpen?.from ?? null;

  const updatePopoverPosition = useCallback(() => {
    if (composing || locked || !showEditor || activeAnchorKind === null || activeAnchorFrom === null) {
      setPopoverAnchor(null);
      return;
    }
    const textarea = bodyRef.current;
    if (!textarea) {
      setPopoverAnchor(null);
      return;
    }
    const caret = getTextareaCaretViewportCoords(textarea, activeAnchorFrom);
    if (!caret) {
      setPopoverAnchor(null);
      return;
    }
    const viewportWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1024;
    const viewportHeight = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 768;
    setPopoverAnchor(
      computeCaretPopoverPosition({
        caret,
        viewportWidth,
        viewportHeight,
        preferredWidth: activeAnchorKind === 'slash' ? 320 : 300,
        estimatedHeight: activeAnchorKind === 'slash' ? 300 : 240,
      }),
    );
  }, [composing, locked, showEditor, activeAnchorKind, activeAnchorFrom]);

  useLayoutEffect(() => {
    updatePopoverPosition();
  }, [updatePopoverPosition, values.body, cursorPos]);

  useEffect(() => {
    if (activeAnchorKind === null || composing) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const textarea = bodyRef.current;
    const reposition = () => updatePopoverPosition();
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (
        textarea?.contains(target) ||
        slashMenuRef.current?.contains(target) ||
        wikiMenuRef.current?.contains(target)
      ) {
        return;
      }
      if (wikiOpen) setWikiDismissedAt(wikiOpen.from);
      if (slashOpen) setSlashDismissedAt(slashOpen.from);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, { capture: true, passive: true });
    textarea?.addEventListener('scroll', reposition, { passive: true });
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      textarea?.removeEventListener('scroll', reposition);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [activeAnchorKind, composing, slashOpen, wikiOpen, updatePopoverPosition]);

  const pickWikiNote = (target: NoteSummary, duplicateTitle: boolean) => {
    if (!wikiOpen || locked) return;
    const dup = duplicateTitle || (wikiTitleCounts.get(normalizeWikiTitle(target.title)) ?? 0) > 1;
    const next = insertWikiLinkAt(values.body, wikiOpen.from, cursorPos, target, dup);
    if (next.value.length > NOTE_BODY_MAX) return;
    edit({ body: next.value });
    setCursorPos(next.caret);
    setWikiDismissedAt(null);
    setWikiIndex(0);
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(next.caret, next.caret);
    });
  };

  const resolveWikiLink: WikiLinkResolver = (target) => {
    const pool = note.deletedAt === null ? [note, ...linkableNotes.filter((n) => n.id !== note.id)] : linkableNotes;
    let found:
      | { id: string; title: string; mine: boolean; visibility: 'private' | 'org'; pinned: boolean; archivedAt: string | null; deletedAt: string | null }
      | undefined;
    if (target.noteId) {
      const noteId = target.noteId;
      found = pool.find((n) => n.deletedAt === null && n.id.toLowerCase() === noteId);
      // Not in the loaded lists (archived, or past their limit): open it by id. The note view reads it under the
      // caller's row policies and answers "not found" alike for a missing or an unreadable note.
      if (!found) {
        const fallbackList: NoteListView = back.list ?? 'mine';
        return {
          href: `/${encodeURIComponent(slug)}/notes?list=${encodeURIComponent(fallbackList)}&note=${encodeURIComponent(noteId)}`,
          label: target.title || noteId,
          available: true,
          onClick: () => void navigate({ to: '/$slug/notes', params: { slug }, search: { list: fallbackList, note: noteId } }),
        };
      }
    } else {
      const norm = normalizeWikiTitle(target.title);
      const matches = pool.filter((n) => n.deletedAt === null && normalizeWikiTitle(n.title) === norm);
      // Prefer another note over the open one, which a title-only link to a shared title would otherwise reopen.
      const others = matches.filter((n) => n.id !== note.id);
      found = others.find((n) => n.mine) ?? others[0] ?? matches[0];
    }
    if (!found) return null;
    const targetList = listOfNote(found, back.list);
    const href = `/${encodeURIComponent(slug)}/notes?list=${encodeURIComponent(targetList)}&note=${encodeURIComponent(found.id)}`;
    return {
      href,
      label: target.title || found.title,
      available: true,
      onClick: () => void navigate({ to: '/$slug/notes', params: { slug }, search: { list: targetList, note: found.id } }),
    };
  };

  const linkAdd = useMutation({
    mutationFn: (target: NoteLinkTargetInput) => api.notes.linkAdd({ noteId: note.id, ...target }),
    onMutate: async (target): Promise<LinkAddMutationContext> => {
      const originOrg = slug;
      const noteQueryKey = orpc.notes.get.queryOptions({ input: { noteId: note.id } }).queryKey;
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          noteQueryKey,
          noteQueryEntry: null,
          tempLinkId: null,
          observedEntries: [],
          abortedOrgSwitch: true,
        };
      }
      await queryClient.cancelQueries({ queryKey: noteQueryKey, exact: true });
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          noteQueryKey,
          noteQueryEntry: null,
          tempLinkId: null,
          observedEntries: [],
          abortedOrgSwitch: true,
        };
      }
      const noteQueryEntry = findQueryCacheEntry(queryClient, noteQueryKey);
      const prevNote = queryClient.getQueryData<Note>(noteQueryKey);
      const observedEntries: ObservedQueryEntry[] =
        noteQueryEntry && prevNote !== undefined ? [{ key: noteQueryKey, entry: noteQueryEntry }] : [];
      const tempLinkId = `optimistic-${crypto.randomUUID()}`;
      const optimisticLink: NoteLink = {
        id: tempLinkId,
        targetType: target.targetType,
        targetId: target.targetId,
        createdAt: new Date().toISOString(),
        available: true,
      };
      let added = false;
      queryClient.setQueryData<Note>(noteQueryKey, (old) => {
        if (!old || old.id !== note.id) return old;
        const already = old.links.some(
          (l) => l.targetType === target.targetType && l.targetId === target.targetId,
        );
        if (already) return old;
        added = true;
        return { ...old, links: [...old.links, optimisticLink] };
      });
      return {
        originOrg,
        noteQueryKey,
        noteQueryEntry,
        tempLinkId: added ? tempLinkId : null,
        observedEntries,
        abortedOrgSwitch: false,
      };
    },
    onSuccess: (done, _target, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (context?.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) return;
      if (context && wasObservedCacheCleared(queryClient, context.observedEntries)) return;
      if (
        context?.noteQueryKey &&
        context.tempLinkId &&
        isSameQueryCacheEntry(queryClient, context.noteQueryKey, context.noteQueryEntry)
      ) {
        queryClient.setQueryData<Note>(context.noteQueryKey, (old) => {
          if (!old || old.id !== note.id) return old;
          return {
            ...old,
            links: old.links.map((l) => (l.id === context.tempLinkId ? { ...l, id: done.linkId } : l)),
          };
        });
      }
      refreshNotesIfSameOrg(originOrg, context?.observedEntries);
    },
    onError: (err, _target, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (context?.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) return;
      if (context && wasObservedCacheCleared(queryClient, context.observedEntries)) return;
      if (
        context?.noteQueryKey &&
        context.tempLinkId &&
        isSameQueryCacheEntry(queryClient, context.noteQueryKey, context.noteQueryEntry)
      ) {
        const tempLinkId = context.tempLinkId;
        queryClient.setQueryData<Note>(context.noteQueryKey, (old) =>
          old && old.id === note.id
            ? { ...old, links: old.links.filter((item) => item.id !== tempLinkId) }
            : old,
        );
      }
      refreshNotesIfSameOrg(originOrg, context?.observedEntries);
      toast(errorMessage(err), 'error');
    },
  });
  const linkRemove = useMutation({
    mutationFn: (linkId: string) => api.notes.linkRemove({ linkId }),
    onMutate: async (linkId): Promise<LinkRemoveMutationContext> => {
      const originOrg = slug;
      const noteQueryKey = orpc.notes.get.queryOptions({ input: { noteId: note.id } }).queryKey;
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          noteQueryKey,
          noteQueryEntry: null,
          removedLink: undefined,
          removedIndex: 0,
          observedEntries: [],
          abortedOrgSwitch: true,
        };
      }
      await queryClient.cancelQueries({ queryKey: noteQueryKey, exact: true });
      if (!isSameOrgContext(originOrg, activeSlugRef)) {
        return {
          originOrg,
          noteQueryKey,
          noteQueryEntry: null,
          removedLink: undefined,
          removedIndex: 0,
          observedEntries: [],
          abortedOrgSwitch: true,
        };
      }
      const noteQueryEntry = findQueryCacheEntry(queryClient, noteQueryKey);
      const prevNote = queryClient.getQueryData<Note>(noteQueryKey);
      const observedEntries: ObservedQueryEntry[] =
        noteQueryEntry && prevNote !== undefined ? [{ key: noteQueryKey, entry: noteQueryEntry }] : [];
      let removedLink: NoteLink | undefined;
      let removedIndex = 0;
      queryClient.setQueryData<Note>(noteQueryKey, (old) => {
        if (!old || old.id !== note.id) return old;
        const idx = old.links.findIndex((item) => item.id === linkId);
        if (idx === -1) return old;
        removedLink = old.links[idx];
        removedIndex = idx;
        return { ...old, links: old.links.filter((item) => item.id !== linkId) };
      });
      return {
        originOrg,
        noteQueryKey,
        noteQueryEntry,
        removedLink,
        removedIndex,
        observedEntries,
        abortedOrgSwitch: false,
      };
    },
    onSuccess: (_done, _linkId, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (context?.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) return;
      refreshNotesIfSameOrg(originOrg, context?.observedEntries);
    },
    onError: (err, _linkId, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (context?.abortedOrgSwitch || !isSameOrgContext(originOrg, activeSlugRef)) return;
      if (context && wasObservedCacheCleared(queryClient, context.observedEntries)) return;
      if (
        context?.noteQueryKey &&
        context.removedLink &&
        isSameQueryCacheEntry(queryClient, context.noteQueryKey, context.noteQueryEntry)
      ) {
        const removedLink = context.removedLink;
        const removedIndex = context.removedIndex;
        queryClient.setQueryData<Note>(context.noteQueryKey, (old) => {
          if (!old || old.id !== note.id) return old;
          if (old.links.some((item) => item.id === removedLink.id)) return old;
          const nextLinks = [...old.links];
          nextLinks.splice(Math.min(removedIndex, nextLinks.length), 0, removedLink);
          return { ...old, links: nextLinks };
        });
      }
      refreshNotesIfSameOrg(originOrg, context?.observedEntries);
      toast(errorMessage(err), 'error');
    },
  });
  // Converts a note line or selection into a private personal to-do (notes plan step N7, #1676).
  const makeTodo = useMutation({
    mutationFn: (title: string) => api.notes.todos.create({ title, timeZone: browserTimeZone(), sourceNoteId: note.id }),
    onMutate: () => {
      setTodoCreatedTitle(null);
      setTodoLineError(null);
      return { originOrg: slug };
    },
    onSuccess: (_done, title, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      setTodoCreatedTitle(title);
      void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
    },
  });
  const makeTodoFromLine = (title: string) => {
    if (!title || makeTodo.isPending) return;
    makeTodo.mutate(title);
  };
  const makeTodoFromSelection = () => {
    const el = bodyRef.current;
    const title = extractNoteTodoTitle(values.body, el?.selectionStart ?? 0, el?.selectionEnd ?? 0);
    if (!title) {
      makeTodo.reset();
      setTodoCreatedTitle(null);
      setTodoLineError(t('makeTodoEmpty'));
      return;
    }
    makeTodo.mutate(title);
  };

  const beforeAction = editable
    ? async () => {
        await saver.settle();
        return !saver.dirty();
      }
    : undefined;
  const refreshFromMeeting = useMutation({
    mutationFn: async () => {
      if (beforeAction) {
        const clean = await beforeAction();
        if (!clean) {
          throw new Error(t('meetingOrigin.saveBeforeRefresh'));
        }
      }
      return api.notes.refreshFromMeetingSummary({ noteId: note.id });
    },
    onMutate: () => ({ originOrg: slug }),
    onSuccess: async (_done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      setConfirmMeetingRefresh(false);
      await reload();
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      await refreshNotes();
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      toast(t('meetingOrigin.refreshedToast'));
    },
  });
  const beforeOpenHistory = editable ? () => saver.settle() : undefined;
  const currentRevision = editable ? () => saver.revision() : undefined;
  const currentNoteSnapshot = editable ? () => ({ body: latestBodyRef.current, revision: saver.revision() }) : undefined;
  const openVersionHistory = async () => {
    await beforeOpenHistory?.();
    setHistoryOpen(true);
  };
  const openSaveTemplate = async () => {
    await beforeOpenHistory?.();
    setSaveTemplateOpen(true);
  };
  const canShowCommentsTrigger = !inTrash && note.visibility === 'org' && writer;
  const canShowShareMenu = writer && !inTrash && (mayManage || canShareComms);
  const canShowDocMoreMenu = !inTrash || mayManage;
  const effectiveInspectorTab = resolveEffectiveInspectorTab(inspectorTab, {
    canShowOutline: !inTrash,
    canShowComments: canShowCommentsTrigger,
    canShowVy: role !== undefined && !inTrash,
  });
  const handleInspectorTrigger = (tab: NoteInspectorTab) => {
    if (!focusMode && inspectorOpen && effectiveInspectorTab === tab) {
      onCloseInspector();
      return;
    }
    onOpenInspectorTab(tab);
  };

  const selectedText =
    editable && showEditor && !locked && selection.end > selection.start
      ? values.body.slice(selection.start, selection.end)
      : '';

  const vyTransform = useMutation({
    mutationFn: async (vars: {
      mode: NoteSelectionTransformMode;
      text: string;
      range: { start: number; end: number };
      sourceBody: string;
      requestId: number;
    }) => {
      const lang: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
      const clipped = vars.text.slice(0, NOTE_SELECTION_MAX_CHARS);
      try {
        return await api.notes.transformSelection({
          noteId: note.id,
          selection: clipped,
          mode: vars.mode,
          language: lang,
        });
      } catch {
        const det = transformSelectionDeterministic(clipped, vars.mode, lang);
        return {
          ai: 'unavailable' as const,
          mode: vars.mode,
          outputText: det.outputText,
          actionItems: det.actionItems,
          tainted: false,
        };
      }
    },
    onSuccess: (res, vars) => {
      if (vars.requestId !== vyRequestIdRef.current || latestBodyRef.current !== vars.sourceBody) return;
      setVyResult(res);
      setVyRange(vars.range);
      setVySourceBody(vars.sourceBody);
    },
  });

  const vyCreateTodos = useMutation({
    mutationFn: async (items: readonly string[]) => {
      const tz = browserTimeZone();
      let created = 0;
      for (const title of items) {
        const trimmed = title.trim();
        if (!trimmed) continue;
        await api.notes.todos.create({
          title: trimmed,
          timeZone: tz,
          sourceNoteId: note.id,
        });
        created += 1;
      }
      return created;
    },
    onMutate: () => ({ originOrg: slug }),
    onSuccess: (created, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
      toast(t('selectionVy.todosCreated', { count: String(created) }), 'success');
    },
    onError: (err, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activeSlugRef)) return;
      toast(t('selectionVy.todosFailed', { reason: errorMessage(err) }), 'error');
    },
  });

  const runSelectionVy = (mode: NoteSelectionTransformMode) => {
    if (locked || !selectedText.trim()) return;
    const requestId = vyRequestIdRef.current + 1;
    vyRequestIdRef.current = requestId;
    vyTransform.mutate({
      mode,
      text: selectedText,
      range: { ...selection },
      sourceBody: values.body,
      requestId,
    });
  };

  const applyVyReplace = () => {
    if (locked || !vyResult || !vyRange || vySourceBody !== values.body) {
      invalidateSelectionVy();
      return;
    }
    const next = replaceSelectionRange(values.body, vyRange, vyResult.outputText);
    if (!next) return;
    setVyUndoBody(values.body);
    edit({ body: next.value });
    setCursorPos(next.end);
    setSelection({ start: next.start, end: next.end });
  };

  const applyVyInsert = () => {
    if (locked || !vyResult || !vyRange || vySourceBody !== values.body) {
      invalidateSelectionVy();
      return;
    }
    const next = insertAfterSelectionRange(values.body, vyRange, vyResult.outputText);
    if (!next) return;
    setVyUndoBody(values.body);
    edit({ body: next.value });
    setCursorPos(next.end);
    setSelection({ start: next.start, end: next.end });
  };

  const undoVyApply = () => {
    if (locked || vyUndoBody === null) return;
    const prev = vyUndoBody;
    setVyUndoBody(null);
    edit({ body: prev });
  };

  const renderMarkdownPreview = () =>
    values.body.trim() === '' ? (
      <p className="text-sm text-subtle-foreground">{t('emptyBody')}</p>
    ) : (
      <Markdown
        text={values.body}
        onMakeTodo={canMakeTodo ? makeTodoFromLine : undefined}
        makeTodoLabel={t('makeTodo')}
        makeTodoAriaLabel={(line) => t('makeTodoOf', { line })}
        makeTodoDisabled={makeTodo.isPending}
        onToggleTask={toggleTask}
        toggleTaskDisabled={locked || state === 'conflict'}
        resolveWikiLink={resolveWikiLink}
        calloutLabels={calloutLabels}
        isTaskSynced={canMakeTodo ? isTaskSynced : undefined}
        syncedTaskLabel={t('syncedTodoBadge')}
        headingIdPrefix={headingIdPrefix}
        renderEmbed={(embed) => renderResolvedEmbed(embed, true)}
        renderImage={renderNoteImage}
      />
    );

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-x-clip lg:flex-row">
      <section
        data-testid="notes-editor-pane"
        aria-label={t('noteLabel')}
        aria-busy={creating || undefined}
        className="min-w-0 flex-1 px-4 py-5 md:px-8"
      >
        <div
          className={cn(
            'w-full',
            focusMode ? 'mx-auto max-w-3xl' : editorMode === 'split' ? 'mx-auto max-w-6xl' : 'mx-auto max-w-4xl',
          )}
        >
          {!focusMode && (
            <Link to="/$slug/notes" params={{ slug }} search={back} className="mb-2 inline-flex min-h-11 items-center text-sm text-link underline lg:hidden">
              {t('back')}
            </Link>
          )}
          <article className="space-y-4" aria-labelledby="note-title">
            <header
              aria-label={t('docBar.label')}
              data-testid="note-doc-bar"
              className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 pb-2.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                {!inTrash && note.parentNoteId && (
                  <NoteBreadcrumbs
                    note={note}
                    notes={linkableNotes}
                    slug={slug}
                    back={back}
                    canReparent={mayManage}
                    isOrgManager={manager}
                    showReparentTrigger={false}
                    pending={reparentNote.isPending}
                    disabled={blocked || state === 'conflict'}
                    errorText={null}
                    onReparent={(nextParentId) => reparentNote.mutate(nextParentId)}
                  />
                )}
                <VisibilityBadge note={note} />
                {note.visibility === 'org' && note.editableByOrg && (
                  <Badge variant="secondary" data-testid="note-wiki-badge">
                    {t('wiki.badge')}
                  </Badge>
                )}
                {note.tainted && (
                  <Badge variant="proposal" title={t('taintedHint')} data-testid="note-ai-badge">
                    {t('aiBadge')}
                  </Badge>
                )}
                {note.pinned && <Badge variant="secondary">{t('pinnedBadge')}</Badge>}
                {note.archivedAt && <Badge variant="outline">{t('archivedBadge')}</Badge>}
                {inTrash && <Badge variant="destructive">{t('trashBadge')}</Badge>}
              </div>

              <div className="flex flex-wrap items-center gap-1">
                <span className="px-1 text-xs text-subtle-foreground" role="status">
                  {creating ? t('creating') : state === 'saving' ? t('saving') : state === 'saved' ? t('saved') : ''}
                </span>
                {editable && !inTrash && (
                  <Button
                    type="button"
                    size="sm"
                    variant={formatBarOpen ? 'secondary' : 'ghost'}
                    aria-expanded={formatBarOpen}
                    aria-label={t('docBar.formatToggleAria')}
                    onClick={() => setFormatBarOpen((v) => !v)}
                    data-testid="note-format-toggle"
                    className="font-semibold tracking-tight max-md:min-h-11"
                  >
                    {t('docBar.formatToggle')}
                  </Button>
                )}
                {canShowShareMenu && (
                  <Popover open={sharePopoverOpen} onOpenChange={setSharePopoverOpen}>
                    <PopoverTrigger
                      render={
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid="note-share-popover-trigger"
                          className="max-md:min-h-11"
                        />
                      }
                    >
                      <span>{t('docBar.shareButton')}</span>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-72 space-y-2 p-2.5" data-testid="note-share-popover">
                      <PopoverTitle className="text-xs font-semibold text-foreground">{t('docBar.shareTitle')}</PopoverTitle>
                      {mayManage && note.mine && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={blocked || inPrivateNotebook}
                          onClick={() => {
                            setSharePopoverOpen(false);
                            if (note.visibility === 'org') act.mutate('unshare');
                            else setConfirmShare(true);
                          }}
                          className="w-full justify-start max-md:min-h-11"
                          data-testid="note-share-org-btn"
                        >
                          {note.visibility === 'org' ? t('makePrivate') : t('makeShared')}
                        </Button>
                      )}
                      {note.mine && inPrivateNotebook && (
                        <p className="text-xs text-subtle-foreground" data-testid="note-private-notebook-share-hint">
                          {t('notebooks.privateNotebookShareHint')}
                        </p>
                      )}
                      {mayManage && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setSharePopoverOpen(false);
                            setPublicShareOpen(true);
                          }}
                          className="w-full justify-start max-md:min-h-11"
                          data-testid="note-public-share-btn"
                        >
                          {t('publicShare.triggerButton')}
                        </Button>
                      )}
                      {canShareComms && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={loadingBody}
                          onClick={() => {
                            setSharePopoverOpen(false);
                            openShareComms(liveBody, false);
                          }}
                          className="w-full justify-start max-md:min-h-11"
                          data-testid="note-share-comms"
                        >
                          {t('exportActions.shareComms')}
                        </Button>
                      )}
                    </PopoverContent>
                  </Popover>
                )}
                {canShowCommentsTrigger && (
                  <Button
                    type="button"
                    size="sm"
                    variant={!focusMode && inspectorOpen && effectiveInspectorTab === 'comments' ? 'secondary' : 'ghost'}
                    aria-pressed={!focusMode && inspectorOpen && effectiveInspectorTab === 'comments'}
                    onClick={() => handleInspectorTrigger('comments')}
                    data-testid="note-doc-comments-btn"
                    className="tabular-nums max-md:min-h-11"
                  >
                    {openCommentCount > 0
                      ? t('docBar.commentsCount', { count: String(openCommentCount) })
                      : t('docBar.commentsButton')}
                  </Button>
                )}
                {!inTrash && (
                  <Button
                    type="button"
                    size="sm"
                    variant={!focusMode && inspectorOpen && effectiveInspectorTab === 'outline' ? 'secondary' : 'ghost'}
                    aria-pressed={!focusMode && inspectorOpen && effectiveInspectorTab === 'outline'}
                    onClick={() => handleInspectorTrigger('outline')}
                    data-testid="note-doc-outline-btn"
                    className="max-md:min-h-11"
                  >
                    {t('docBar.outlineButton')}
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={!focusMode && inspectorOpen && effectiveInspectorTab === 'details' ? 'secondary' : 'ghost'}
                  aria-pressed={!focusMode && inspectorOpen && effectiveInspectorTab === 'details'}
                  onClick={() => handleInspectorTrigger('details')}
                  data-testid="note-doc-details-btn"
                  className="max-md:min-h-11"
                >
                  {t('docBar.detailsButton')}
                </Button>
                {role !== undefined && !inTrash && (
                  <Button
                    type="button"
                    size="sm"
                    variant={!focusMode && inspectorOpen && effectiveInspectorTab === 'vy' ? 'secondary' : 'ghost'}
                    aria-pressed={!focusMode && inspectorOpen && effectiveInspectorTab === 'vy'}
                    onClick={() => handleInspectorTrigger('vy')}
                    data-testid="note-doc-vy-btn"
                    className="gap-1 max-md:min-h-11"
                  >
                    <ProjectIcon name="sparkles" className="size-3.5" />
                    <span>{t('docBar.vyButton')}</span>
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={focusMode ? 'default' : 'ghost'}
                  aria-pressed={focusMode}
                  onClick={onToggleFocusMode}
                  data-testid="notes-focus-mode-toggle"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="file" className="size-3.5" />
                  <span className="max-sm:sr-only">{t('workspace.focusMode')}</span>
                </Button>
                {canShowDocMoreMenu && (
                <Popover open={docMoreOpen} onOpenChange={setDocMoreOpen}>
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={t('docBar.moreActions')}
                        data-testid="note-doc-more-btn"
                        className="max-md:min-h-11 max-md:min-w-11"
                      />
                    }
                  >
                    <span aria-hidden="true">···</span>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-64 space-y-1 p-1.5" data-testid="note-doc-more-popover">
                    {!inTrash && mayManage && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={blocked || state === 'conflict' || reparentNote.isPending}
                        onClick={() => {
                          setDocMoreOpen(false);
                          reparentNote.reset();
                          setReparentOpen((open) => !open);
                        }}
                        className="w-full justify-start gap-2 max-md:min-h-11"
                        data-testid="note-reparent-trigger"
                      >
                        <ProjectIcon name="cornerDownRight" className="size-3.5" />
                        <span>{t('wiki.reparentButton')}</span>
                      </Button>
                    )}
                    {!inTrash && canAddSubpage && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={createSubpage.isPending}
                        disabled={blocked || createSubpage.isPending}
                        onClick={() => {
                          if (blocked || createSubpage.isPending) return;
                          setDocMoreOpen(false);
                          createSubpage.mutate();
                        }}
                        className="w-full justify-start gap-2 max-md:min-h-11"
                        data-testid="note-add-subpage-btn"
                      >
                        <ProjectIcon name="plus" className="size-3.5" />
                        <span>{t('wiki.addSubpage')}</span>
                      </Button>
                    )}
                    {!inTrash && canToggleWiki && (
                      <div className="px-1 py-1">
                        <NoteWikiToggle
                          visibility={note.visibility}
                          editableByOrg={note.editableByOrg === true}
                          canToggle={canToggleWiki}
                          pending={wikiToggle.isPending}
                          disabled={blocked || state === 'conflict'}
                          onToggle={(next) => wikiToggle.mutate(next)}
                        />
                      </div>
                    )}
                    {!inTrash && mayManage && (note.docKind ?? 'note') !== 'sop' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={sopUpdate.isPending}
                        disabled={blocked || state === 'conflict' || sopUpdate.isPending}
                        onClick={() => {
                          setDocMoreOpen(false);
                          sopUpdate.mutate({ docKind: 'sop', sopStatus: 'draft' });
                        }}
                        className="w-full justify-start gap-2 max-md:min-h-11"
                        data-testid="note-sop-promote-btn"
                      >
                        <ProjectIcon name="check" className="size-3.5" />
                        <span>{t('sop.promoteButton')}</span>
                      </Button>
                    )}
                    {hasProjects && writer && !inTrash && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={locked || act.isPending}
                        onClick={() => {
                          setDocMoreOpen(false);
                          setKickoffDialogOpen(true);
                        }}
                        className="w-full justify-start gap-2 max-md:min-h-11"
                        data-testid="note-kickoff-project-menu-item"
                      >
                        <ProjectIcon name="board" className="size-3.5" />
                        <span>{t('projectKickoff.triggerAction')}</span>
                      </Button>
                    )}
                    {!inTrash && editable && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={locked}
                          onClick={() => {
                            setDocMoreOpen(false);
                            openEmbedPicker('task');
                          }}
                          className="w-full justify-start gap-2 max-md:min-h-11"
                          data-testid="note-menu-insert-embed-btn"
                        >
                          <ProjectIcon name="board" className="size-3.5" />
                          <span>{t('embeds.insertMenuAction')}</span>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={blocked || state === 'conflict'}
                          onClick={() => {
                            setDocMoreOpen(false);
                            setSopVyOpen(true);
                          }}
                          className="w-full justify-start gap-2 max-md:min-h-11"
                          data-testid="note-menu-standardize-sop"
                        >
                          <ProjectIcon name="sparkles" className="size-3.5" />
                          <span>{t('sopVy.triggerButton')}</span>
                        </Button>
                      </>
                    )}
                    {!inTrash && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          loading={exportingSingle}
                          disabled={loadingBody || exportingSingle}
                          onClick={() => {
                            setDocMoreOpen(false);
                            void exportSingleMd();
                          }}
                          className="w-full justify-start gap-2 max-md:min-h-11"
                          data-testid="note-export-md"
                        >
                          <ProjectIcon name="download" className="size-3.5" />
                          <span>{t('exportActions.downloadMd')}</span>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={loadingBody}
                          onClick={() => {
                            setDocMoreOpen(false);
                            openPrintPreview();
                          }}
                          className="w-full justify-start gap-2 max-md:min-h-11"
                          data-testid="note-print-pdf"
                        >
                          <ProjectIcon name="file" className="size-3.5" />
                          <span>{t('exportActions.printPdf')}</span>
                        </Button>
                      </>
                    )}
                    {!inTrash && role !== undefined && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={blocked}
                        onClick={() => {
                          setDocMoreOpen(false);
                          void openVersionHistory();
                        }}
                        className="w-full justify-start gap-2 max-md:min-h-11"
                        data-testid="note-menu-version-history"
                      >
                        <ProjectIcon name="clock" className="size-3.5" />
                        <span>{t('versions.openBtn')}</span>
                      </Button>
                    )}
                    {!inTrash && writer && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={blocked || note.tainted}
                          aria-describedby={note.tainted ? `note-menu-tainted-hint-${note.id}` : undefined}
                          onClick={() => {
                            setDocMoreOpen(false);
                            void openSaveTemplate();
                          }}
                          className="w-full justify-start gap-2 max-md:min-h-11"
                          data-testid="note-menu-save-template"
                        >
                          <ProjectIcon name="template" className="size-3.5" />
                          <span>{t('templates.saveAsTemplateBtn')}</span>
                        </Button>
                        {note.tainted && (
                          <p id={`note-menu-tainted-hint-${note.id}`} className="px-2 text-xs text-subtle-foreground">
                            {t('templates.taintedBlocked')}
                          </p>
                        )}
                      </>
                    )}
                    {mayManage && (
                      <div className="mt-1 space-y-1 border-t border-border pt-1">
                        {inTrash ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={blocked}
                            onClick={() => {
                              setDocMoreOpen(false);
                              act.mutate('restore');
                            }}
                            className="w-full justify-start gap-2 max-md:min-h-11"
                            data-testid="note-menu-restore-btn"
                          >
                            <span>{t('restore')}</span>
                          </Button>
                        ) : (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={blocked}
                              onClick={() => {
                                setDocMoreOpen(false);
                                act.mutate(note.pinned ? 'unpin' : 'pin');
                              }}
                              className="w-full justify-start gap-2 max-md:min-h-11"
                              data-testid="note-pin-btn"
                            >
                              <span>{note.pinned ? t('unpin') : t('pin')}</span>
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={blocked}
                              onClick={() => {
                                setDocMoreOpen(false);
                                act.mutate(note.archivedAt ? 'restore' : 'archive');
                              }}
                              className="w-full justify-start gap-2 max-md:min-h-11"
                              data-testid="note-archive-btn"
                            >
                              <ProjectIcon name="archive" className="size-3.5" />
                              <span>{note.archivedAt ? t('restore') : t('archive')}</span>
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={blocked}
                              onClick={() => {
                                setDocMoreOpen(false);
                                act.mutate('delete');
                              }}
                              className="w-full justify-start gap-2 text-destructive hover:text-destructive max-md:min-h-11"
                              data-testid="note-delete-btn"
                            >
                              <ProjectIcon name="trash" className="size-3.5" />
                              <span>{t('delete')}</span>
                            </Button>
                          </>
                        )}
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
                )}
              </div>
            </header>

            {!inTrash && mayManage && reparentOpen && (
              <NoteReparentPicker
                note={note}
                notes={linkableNotes}
                isOrgManager={manager}
                pending={reparentNote.isPending}
                disabled={blocked || state === 'conflict'}
                errorText={reparentNote.error ? errorMessage(reparentNote.error) : null}
                onReparent={(nextParentId) => reparentNote.mutate(nextParentId)}
                onClose={() => {
                  reparentNote.reset();
                  setReparentOpen(false);
                }}
              />
            )}
            {reparentNote.error && !reparentOpen && <ErrorText>{errorMessage(reparentNote.error)}</ErrorText>}
            {wikiToggle.error && <ErrorText>{errorMessage(wikiToggle.error)}</ErrorText>}
            {createSubpage.error && <ErrorText>{errorMessage(createSubpage.error)}</ErrorText>}
            {sopUpdate.error && note.docKind !== 'sop' && <ErrorText>{errorMessage(sopUpdate.error)}</ErrorText>}

            {!inTrash && note.docKind === 'sop' && (
              <NoteSopControlBar
                note={note}
                canManageSop={mayManage && !inTrash}
                pending={sopUpdate.isPending}
                disabled={blocked || state === 'conflict'}
                error={sopUpdate.error}
                todayIso={todayIso}
                onUpdateSop={(payload) => sopUpdate.mutate(payload)}
                noteId={note.id}
                noteTitle={note.title}
                slug={slug}
                projectsEnabled={hasProjects}
                canConvertToPlaybook={hasProjects && writer && !inTrash}
                isOrgManager={role === 'owner' || role === 'admin'}
                readReceiptSlot={
                  note.visibility === 'org' && note.docKind === 'sop' && note.sopStatus === 'active' && writer ? (
                    <NoteSopReadReceipt note={note} slug={slug} role={role} inline />
                  ) : undefined
                }
              />
            )}

            {confirmShare && (
              <div className="space-y-2 rounded-lg border p-3 text-sm" role="alertdialog" aria-label={t('shareTitle')}>
                <p className="text-foreground">{t('shareConfirm')}</p>
                <div className="flex gap-2">
                  <Button size="sm" disabled={blocked} onClick={() => act.mutate('share')}>
                    {t('makeShared')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmShare(false)}>
                    {t('cancel')}
                  </Button>
                </div>
              </div>
            )}

            {inTrash && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                <p className="text-subtle-foreground">{t('trashHint')}</p>
                {mayManage && (
                  <Button size="sm" variant="outline" disabled={blocked} onClick={() => act.mutate('restore')} className="max-md:min-h-11">
                    {t('restore')}
                  </Button>
                )}
              </div>
            )}
            {showActionSpinner && <Spinner />}
            {act.error && <ErrorText>{errorMessage(act.error)}</ErrorText>}

            {note.tainted && (
              <p role="note" data-testid="note-tainted-hint" className="rounded-md border border-proposal/30 bg-proposal/5 px-3 py-2 text-xs text-foreground">
                {t('taintedHint')}
              </p>
            )}

            {note.sourceMeetingId && (
              <div
                role="region"
                aria-label={t('meetingOrigin.bannerLabel')}
                data-testid="note-meeting-banner"
                className="space-y-2 rounded-md border border-border bg-muted/40 px-3 py-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant="outline" data-testid="note-editor-meeting-badge">
                      {t('meetingOrigin.badge')}
                    </Badge>
                    {sourceMeetingQuery.data && (
                      <span className="font-medium text-foreground" data-testid="note-meeting-meta">
                        {sourceMeetingQuery.data.title}
                        <span className="ml-1.5 font-normal text-subtle-foreground tabular-nums">
                          ({f.date(sourceMeetingQuery.data.startedAt ?? sourceMeetingQuery.data.createdAt)})
                        </span>
                      </span>
                    )}
                    <Link
                      to="/$slug/meetings/$id"
                      params={{ slug, id: note.sourceMeetingId }}
                      className="inline-flex min-h-11 items-center font-medium text-link underline md:min-h-0"
                      data-testid="note-meeting-link"
                    >
                      {t('meetingOrigin.openMeeting')}
                    </Link>
                    {meetingTodoCount > 0 && (
                      <Link
                        to="/$slug/my-work"
                        params={{ slug }}
                        className="inline-flex min-h-11 items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                        data-testid="note-meeting-todos-pill"
                      >
                        <Badge variant="secondary" className="hover:bg-muted">
                          {t('meetingOrigin.linkedTodos', { count: meetingTodoCount })}
                        </Badge>
                      </Link>
                    )}
                    {meetingNoteStale && (
                      <Badge variant="warning" data-testid="note-meeting-stale-badge">
                        {t('meetingOrigin.staleBadge')}
                      </Badge>
                    )}
                  </div>
                  {note.sourceKind === 'summary' && canEditAuthorOnly && !confirmMeetingRefresh && (
                    <Button
                      type="button"
                      size="sm"
                      variant={meetingNoteStale ? 'default' : 'outline'}
                      disabled={blocked || refreshFromMeeting.isPending}
                      loading={refreshFromMeeting.isPending}
                      onClick={() => {
                        refreshFromMeeting.reset();
                        setConfirmMeetingRefresh(true);
                      }}
                      className="max-md:min-h-11"
                      data-testid="note-meeting-refresh-btn"
                    >
                      {t('meetingOrigin.refreshButton')}
                    </Button>
                  )}
                </div>
                {note.sourceKind === 'summary' && canEditAuthorOnly && confirmMeetingRefresh && (
                  <div
                    role="alertdialog"
                    aria-label={t('meetingOrigin.refreshConfirmTitle')}
                    data-testid="note-meeting-refresh-confirm-box"
                    className="space-y-2 rounded-md border border-border bg-background p-2.5 text-xs"
                  >
                    <p className="text-foreground">{t('meetingOrigin.refreshConfirmBody')}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        disabled={blocked || refreshFromMeeting.isPending}
                        loading={refreshFromMeeting.isPending}
                        onClick={() => refreshFromMeeting.mutate()}
                        className="max-md:min-h-11"
                        data-testid="note-meeting-refresh-confirm"
                      >
                        {t('meetingOrigin.refreshConfirmAction')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={refreshFromMeeting.isPending}
                        onClick={() => setConfirmMeetingRefresh(false)}
                        className="max-md:min-h-11"
                        data-testid="note-meeting-refresh-cancel"
                      >
                        {t('cancel')}
                      </Button>
                    </div>
                  </div>
                )}
                {refreshFromMeeting.error && <ErrorText>{errorMessage(refreshFromMeeting.error)}</ErrorText>}
              </div>
            )}

            {editable ? (
              <>
                <label htmlFor="note-title" className="sr-only">
                  {t('titleLabel')}
                </label>
                <Input
                  id="note-title"
                  value={values.title}
                  maxLength={200}
                  disabled={locked}
                  autoFocus={focusTitle}
                  onChange={(e) => edit({ title: e.target.value })}
                  className="h-auto border-0 bg-transparent px-0 py-1 text-2xl font-bold tracking-tight shadow-none focus-visible:border-0 focus-visible:ring-2 focus-visible:ring-ring/40 dark:bg-transparent"
                />
                {formatBarOpen && (
                  <div
                    data-testid="note-format-bar"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/30 px-2.5 py-1.5"
                  >
                    <div className="flex items-center gap-1" role="group" aria-label={t('editorMode.label')}>
                      <Button
                        type="button"
                        variant={editorMode === 'write' ? 'outline' : 'ghost'}
                        size="sm"
                        className="max-md:min-h-11"
                        onClick={() => setUserEditorMode('write')}
                        aria-pressed={editorMode === 'write'}
                        data-testid="note-mode-write"
                      >
                        {t('write')}
                      </Button>
                      <Button
                        type="button"
                        variant={editorMode === 'split' ? 'outline' : 'ghost'}
                        size="sm"
                        className="hidden lg:inline-flex"
                        onClick={() => setUserEditorMode('split')}
                        aria-pressed={editorMode === 'split'}
                        data-testid="note-mode-split"
                      >
                        {t('split')}
                      </Button>
                      <Button
                        type="button"
                        variant={editorMode === 'preview' ? 'outline' : 'ghost'}
                        size="sm"
                        className="max-md:min-h-11"
                        onClick={() => setUserEditorMode('preview')}
                        aria-pressed={editorMode === 'preview'}
                        data-testid="note-mode-preview"
                      >
                        {t('preview')}
                      </Button>
                    </div>
                    {!isPreviewOnly && (
                      <div role="group" aria-label={t('toolbar.label')} className="flex flex-wrap items-center gap-1">
                        {FORMATS.map(({ format: kind, key, aria }) => (
                          <Button
                            key={kind}
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={locked}
                            // Keeps the textarea's selection: the button takes no focus from it.
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => format(kind)}
                            aria-keyshortcuts={aria}
                            aria-label={key ? t(`toolbar.${kind}Hint`, { keys: `${MOD}${key}` }) : t(`toolbar.${kind}`)}
                            className="max-md:min-h-11"
                          >
                            {t(`toolbar.${kind}`)}
                          </Button>
                        ))}
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="max-md:min-h-11"
                          disabled={locked}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => openEmbedPicker('task')}
                          data-testid="note-insert-embed-btn"
                        >
                          {t('embeds.insertButton')}
                        </Button>
                        {canMakeTodo && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="max-md:min-h-11"
                            loading={makeTodo.isPending}
                            disabled={locked || makeTodo.isPending}
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={makeTodoFromSelection}
                            data-testid="note-make-todo"
                          >
                            {t('makeTodo')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {loadingBody ? (
                  <p role="status" data-testid="note-body-loading" className="min-h-[60vh] py-2 text-sm text-subtle-foreground">
                    {t('loadingBody')}
                  </p>
                ) : isPreviewOnly ? (
                  <div className="min-h-[60vh] py-1">{renderMarkdownPreview()}</div>
                ) : (
                  <>
                    <NoteSelectionBar
                      selectedText={selectedText}
                      disabled={locked}
                      canMakeTodo={canMakeTodo}
                      makeTodoPending={makeTodo.isPending}
                      onFormat={format}
                      onMakeTodo={makeTodoFromSelection}
                      extraActions={
                        <>
                          <NoteSelectionVyTriggers
                            disabled={locked}
                            pendingMode={vyTransform.isPending ? (vyTransform.variables?.mode ?? null) : null}
                            onSelectMode={runSelectionVy}
                          />
                          {canShareComms && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={locked}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => openShareComms(selectedText, true)}
                              aria-label={t('shareComms.selectionActionAria')}
                              data-testid="note-selection-share-comms"
                              className="max-md:min-h-11"
                            >
                              {t('shareComms.selectionAction')}
                            </Button>
                          )}
                        </>
                      }
                    />
                    <NoteSelectionVyPanel
                      result={vyResult}
                      pending={vyTransform.isPending}
                      pendingMode={vyTransform.isPending ? (vyTransform.variables?.mode ?? null) : null}
                      canCreateTodos={canMakeTodo}
                      creatingTodos={vyCreateTodos.isPending}
                      disabled={locked}
                      onReplace={applyVyReplace}
                      onInsert={applyVyInsert}
                      onCreateTodos={
                        vyResult && vyResult.actionItems.length > 0
                          ? () => vyCreateTodos.mutate(vyResult.actionItems)
                          : undefined
                      }
                      onDismiss={invalidateSelectionVy}
                    />
                    <NoteSelectionVyUndoBar
                      visible={vyUndoBody !== null}
                      disabled={locked}
                      onUndo={undoVyApply}
                      onDismiss={() => setVyUndoBody(null)}
                    />
                    <div className={cn(editorMode === 'split' ? 'grid grid-cols-1 gap-4 lg:grid-cols-2' : 'space-y-2')}>
                      <div className="min-w-0 space-y-2">
                        <label htmlFor="note-body" className="sr-only">
                          {t('bodyLabel')}
                        </label>
                        <Textarea
                          id="note-body"
                          ref={bodyRef}
                          value={values.body}
                          rows={16}
                          maxLength={NOTE_BODY_MAX}
                          disabled={locked}
                          {...wikiComboboxAriaProps(
                            wikiOpen !== null
                              ? {
                                  open: true,
                                  listboxId: wikiListboxId,
                                  activeIndex: safeWikiIndex,
                                  matchCount: wikiFiltered.length,
                                }
                              : {
                                  open: slashOpen !== null,
                                  listboxId: slashListboxId,
                                  activeIndex: safeSlashIndex,
                                  matchCount: slashFiltered.length,
                                },
                          )}
                          onPaste={attachmentUploader.onEditorPaste}
                          onCompositionStart={() => setComposing(true)}
                          onCompositionEnd={(e) => {
                            setComposing(false);
                            syncSelection(e.currentTarget);
                          }}
                          onChange={(e) => {
                            if (locked) return;
                            const nextPos = e.target.selectionStart ?? e.target.value.length;
                            setCursorPos(nextPos);
                            setSelection({ start: nextPos, end: nextPos });
                            setVyUndoBody(null);
                            setWikiDismissedAt(null);
                            setWikiIndex(0);
                            setSlashDismissedAt(null);
                            setSlashIndex(0);
                            edit({ body: e.target.value });
                          }}
                          onScroll={() => updatePopoverPosition()}
                          onSelect={(e) => syncSelection(e.currentTarget)}
                          onClick={(e) => syncSelection(e.currentTarget)}
                          onKeyUp={(e) => syncSelection(e.currentTarget)}
                          onMouseUp={(e) => syncSelection(e.currentTarget)}
                          onKeyDown={(e) => {
                            if (locked) return;
                            const isIme = composing || e.nativeEvent.isComposing;
                            if (wikiOpen !== null && !isIme) {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                setWikiDismissedAt(wikiOpen.from);
                                return;
                              }
                              if (wikiFiltered.length > 0 && e.key === 'ArrowDown') {
                                e.preventDefault();
                                setWikiIndex((safeWikiIndex + 1) % wikiFiltered.length);
                                return;
                              }
                              if (wikiFiltered.length > 0 && e.key === 'ArrowUp') {
                                e.preventDefault();
                                setWikiIndex((safeWikiIndex - 1 + wikiFiltered.length) % wikiFiltered.length);
                                return;
                              }
                              if (wikiFiltered.length > 0 && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.key === 'Enter' || e.key === 'Tab')) {
                                e.preventDefault();
                                const chosen = wikiFiltered[safeWikiIndex]!;
                                const dup = (wikiTitleCounts.get(normalizeWikiTitle(chosen.title)) ?? 0) > 1;
                                pickWikiNote(chosen, dup);
                                return;
                              }
                            }
                            if (slashOpen !== null && !isIme) {
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                setSlashDismissedAt(slashOpen.from);
                                return;
                              }
                              if (slashFiltered.length > 0 && e.key === 'ArrowDown') {
                                e.preventDefault();
                                setSlashIndex((safeSlashIndex + 1) % slashFiltered.length);
                                return;
                              }
                              if (slashFiltered.length > 0 && e.key === 'ArrowUp') {
                                e.preventDefault();
                                setSlashIndex((safeSlashIndex - 1 + slashFiltered.length) % slashFiltered.length);
                                return;
                              }
                              if (slashFiltered.length > 0 && e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                                e.preventDefault();
                                const chosen = slashFiltered[safeSlashIndex]!;
                                pickSlashCommand(chosen.id);
                                return;
                              }
                            }
                            const kind = shortcutFormat({ ...e, code: e.code, isComposing: isIme });
                            if (!kind) return;
                            e.preventDefault();
                            // Ctrl+K also opens the command palette from the window; here it is the editor's.
                            e.stopPropagation();
                            format(kind);
                          }}
                          placeholder={t('bodyPlaceholder')}
                          className="min-h-[60vh] resize-none border-0 bg-transparent px-0 py-1 font-mono text-sm leading-relaxed shadow-none focus-visible:border-0 focus-visible:ring-1 focus-visible:ring-ring/30 dark:bg-transparent"
                        />
                        {slashOpen !== null && (
                          <NoteSlashMenu
                            listboxId={slashListboxId}
                            commands={slashFiltered}
                            activeIndex={safeSlashIndex}
                            onPick={pickSlashCommand}
                            anchorPosition={popoverAnchor}
                            menuRef={slashMenuRef}
                          />
                        )}
                        {wikiOpen !== null && (
                          <NoteWikilinkMenu
                            listboxId={wikiListboxId}
                            query={wikiOpen.query}
                            candidates={autocompletePool}
                            activeIndex={safeWikiIndex}
                            onPick={pickWikiNote}
                            anchorPosition={popoverAnchor}
                            menuRef={wikiMenuRef}
                          />
                        )}
                      </div>
                      {editorMode === 'split' && (
                        <div
                          data-testid="note-split-preview"
                          aria-label={t('preview')}
                          className="hidden min-h-[60vh] min-w-0 rounded-md border px-3 py-2 lg:block"
                        >
                          {renderMarkdownPreview()}
                        </div>
                      )}
                    </div>
                  </>
                )}
                {looksLikePassword(`${values.title}\n${values.body}`) && (
                  <p role="note" className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-foreground">
                    {t('passwordWarning')}
                  </p>
                )}
              </>
            ) : (
              <>
                <h2 id="note-title" className="text-2xl font-bold tracking-tight text-foreground">
                  {note.title}
                </h2>
                {loadingBody ? (
                  <p role="status" data-testid="note-body-loading" className="py-2 text-sm text-subtle-foreground">
                    {t('loadingBody')}
                  </p>
                ) : note.body.trim() === '' ? (
                  <p className="text-sm text-subtle-foreground">{t('emptyBody')}</p>
                ) : (
                  <Markdown
                    text={note.body}
                    onMakeTodo={canMakeTodo ? makeTodoFromLine : undefined}
                    makeTodoLabel={t('makeTodo')}
                    makeTodoAriaLabel={(line) => t('makeTodoOf', { line })}
                    makeTodoDisabled={makeTodo.isPending}
                    resolveWikiLink={resolveWikiLink}
                    calloutLabels={calloutLabels}
                    headingIdPrefix={headingIdPrefix}
                    renderEmbed={(embed) => renderResolvedEmbed(embed, true)}
                    renderImage={renderNoteImage}
                  />
                )}
                {!note.mine && <p className="text-xs text-subtle-foreground">{t('readOnly')}</p>}
              </>
            )}

            {todoCreatedTitle && (
              <p role="status" data-testid="note-todo-created" className="flex flex-wrap items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm text-foreground">
                <span>{t('todoCreated', { title: todoCreatedTitle })}</span>
                <Link to="/$slug/my-work" params={{ slug }} className="text-link underline">
                  {t('openMyWork')}
                </Link>
              </p>
            )}
            {todoLineError && <ErrorText>{todoLineError}</ErrorText>}
            {makeTodo.error && <ErrorText>{errorMessage(makeTodo.error)}</ErrorText>}

            {!inTrash && (
              <NoteAttachments
                attachments={note.attachments ?? []}
                slug={slug}
                canUpload={canEditAuthorOnly && !locked}
                canDelete={mayManage && !locked}
                uploader={attachmentUploader}
                onInsertImage={editable && !locked ? handleInsertAttachmentImage : undefined}
                onAttachmentDeleted={handleAttachmentDeleted}
              />
            )}

            {summarySyncError && (
              <div className="flex flex-wrap items-center gap-2" role="alert" data-testid="note-vy-sync-error">
                <ErrorText>{t('vy.syncReloadError')}</ErrorText>
                <Button size="sm" variant="outline" onClick={() => void reload().catch(() => {})}>
                  {t('reload')}
                </Button>
              </div>
            )}
            {state === 'conflict' && (
              <NoteRevisionConflictBanner
                reloading={reloadingLatest}
                onReload={() => void reload().catch((err) => toast(errorMessage(err), 'error'))}
              />
            )}
            {state === 'error' && <ErrorText>{errorMessage(saveError)}</ErrorText>}
          </article>
        </div>
        {printOpen && (
          <Suspense fallback={null}>
            <LazyNotePrintDialog
              open={printOpen}
              onOpenChange={setPrintOpen}
              title={liveTitle}
              body={liveBody}
              visibility={note.visibility}
              tags={liveTags}
              updatedAt={note.updatedAt}
              calloutLabels={calloutLabels}
              renderEmbed={(embed) => renderResolvedEmbed(embed, false)}
              renderImage={(image) => renderNoteImage(image, true)}
              imagesLoading={loadingPrintImageIds.size > 0}
            />
          </Suspense>
        )}
        {editable && embedPicker.open && (
          <Suspense fallback={null}>
            <LazyNoteEmbedPickerDialog
              open={embedPicker.open}
              onOpenChange={(nextOpen) => {
                setEmbedPicker((prev) =>
                  nextOpen ? { ...prev, open: true } : { ...prev, open: false, range: null },
                );
                if (!nextOpen) {
                  requestAnimationFrame(() => {
                    const target = bodyRef.current;
                    if (target && document.activeElement !== target) {
                      target.focus();
                    }
                  });
                }
              }}
              initialTab={embedPicker.tab}
              projectsEnabled={hasProjects}
              onPick={handlePickEmbed}
            />
          </Suspense>
        )}
        {canShareComms && shareCommsState.open && (
          <Suspense fallback={null}>
            <LazyNoteShareCommsDialog
              open={shareCommsState.open}
              onOpenChange={(open) => setShareCommsState((prev) => ({ ...prev, open }))}
              slug={slug}
              noteVisibility={note.visibility}
              initialTitle={liveTitle}
              initialExcerpt={shareCommsState.excerpt}
              fromSelection={shareCommsState.fromSelection}
            />
          </Suspense>
        )}
        {mayManage && publicShareOpen && (
          <Suspense fallback={null}>
            <LazyNoteShareDialog
              open={publicShareOpen}
              onOpenChange={setPublicShareOpen}
              slug={slug}
              noteId={note.id}
              noteVisibility={note.visibility}
            />
          </Suspense>
        )}
        {hasProjects && writer && !inTrash && kickoffDialogOpen && (
          <Suspense fallback={null}>
            <LazyNoteProjectKickoffDialog
              open={kickoffDialogOpen}
              onOpenChange={setKickoffDialogOpen}
              slug={slug}
              note={editable ? { ...note, title: liveTitle, body: liveBody } : note}
              editable={editable}
              beforeAction={beforeAction}
              getNoteSnapshot={currentNoteSnapshot}
              onEmbedApplied={(nextBody, nextRevision) => {
                saver.reset(nextRevision);
                latestValuesRef.current = { ...latestValuesRef.current, body: nextBody };
                latestBodyRef.current = nextBody;
                setValues((prev) => ({ ...prev, body: nextBody }));
                invalidateSelectionVy();
                setVyUndoBody(null);
              }}
            />
          </Suspense>
        )}
        {editable && sopVyOpen && (
          <Suspense fallback={null}>
            <LazyNoteSopVyDialog
              slug={slug}
              noteId={note.id}
              noteRevision={note.revision}
              open={sopVyOpen}
              onOpenChange={setSopVyOpen}
              beforeAction={async () => {
                await saver.settle();
                if (saver.dirty()) {
                  throw new Error(t('conflict'));
                }
                return saver.revision();
              }}
              onApplied={async (nextRevision, { suggestedReviewDays }) => {
                const originOrg = slug;
                if ((note.docKind ?? 'note') !== 'sop' && mayManage) {
                  try {
                    const reviewDueOn = addTodoLocalDays(todayIso, suggestedReviewDays);
                    await api.notes.setSopStatus({
                      noteId: note.id,
                      expectedRevision: nextRevision,
                      docKind: 'sop',
                      sopStatus: 'draft',
                      reviewDueOn,
                    });
                  } catch {
                    // Degrade gracefully when caller lacks SOP management permission; never fail the saved text edit.
                  }
                }
                if (!isSameOrgContext(originOrg, activeSlugRef)) return;
                await reload();
                if (!isSameOrgContext(originOrg, activeSlugRef)) return;
                await refreshNotes();
                if (!isSameOrgContext(originOrg, activeSlugRef)) return;
                toast(t('sopVy.appliedToast'), 'success');
              }}
            />
          </Suspense>
        )}
        {!inTrash && role !== undefined && (
          <NoteVersionHistoryButton
            hideTrigger
            open={historyOpen}
            onOpenChange={setHistoryOpen}
            slug={slug}
            note={note}
            currentTitle={liveTitle}
            currentBody={liveBody}
            currentTags={liveTags}
            canRestore={canRestoreHistory}
            disabled={blocked}
            beforeOpen={beforeOpenHistory}
            prepareRestore={beforeAction}
            getCurrentRevision={currentRevision}
            onRestored={async () => {
              const originOrg = slug;
              if (!isSameOrgContext(originOrg, activeSlugRef)) return;
              await reload();
              refreshNotesIfSameOrg(originOrg);
            }}
          />
        )}
        {!inTrash && writer && (
          <SaveAsTemplateButton
            hideTrigger
            open={saveTemplateOpen}
            onOpenChange={setSaveTemplateOpen}
            slug={slug}
            title={liveTitle}
            body={liveBody}
            tags={liveTags}
            defaultVisibility={note.visibility}
            disabled={blocked || note.tainted}
            disabledHint={note.tainted ? t('templates.taintedBlocked') : undefined}
            beforeOpen={beforeOpenHistory}
          />
        )}
      </section>
      {inspectorPresence.mounted && (
        <NoteInspectorPane
          note={note}
          slug={slug}
          role={role}
          wholeOrgScope={wholeOrgScope}
          currentUserId={currentUserId}
          currentList={back.list}
          notebooks={notebooks}
          editable={editable}
          mayManage={mayManage}
          writer={writer}
          inTrash={inTrash}
          locked={locked}
          blocked={blocked}
          saveConflictOrError={state === 'conflict' || state === 'error'}
          summarySyncError={summarySyncError}
          titleValue={values.title}
          bodyValue={values.body}
          tagsValue={values.tags}
          onChangeTags={(nextTags) => edit({ tags: nextTags })}
          onClickTag={onTag}
          onChangeNotebook={(nextId) => notebookAssign.mutate(nextId)}
          notebookAssignPending={notebookAssign.isPending}
          notebookAssignError={notebookAssign.error}
          onAddLink={(target) => linkAdd.mutateAsync(target)}
          linkAddPending={linkAdd.isPending}
          linkAddError={linkAdd.error}
          onClearLinkAddError={() => linkAdd.reset()}
          onRemoveLink={(linkId) => {
            if (!linkId.startsWith('optimistic-')) linkRemove.mutate(linkId);
          }}
          removingLinkId={linkRemove.isPending ? linkRemove.variables : undefined}
          linkRemoveError={linkRemove.error}
          currentRevision={currentRevision}
          beforeAction={beforeAction}
          beforeOpenHistory={beforeOpenHistory}
          onRestored={async () => {
            const originOrg = slug;
            if (!isSameOrgContext(originOrg, activeSlugRef)) return;
            await reload();
            refreshNotesIfSameOrg(originOrg);
          }}
          onSummaryApplyingChange={setApplyingSummary}
          onSummaryAccepted={async () => {
            const originOrg = slug;
            try {
              if (!isSameOrgContext(originOrg, activeSlugRef)) return;
              await reload();
              refreshNotesIfSameOrg(originOrg);
            } catch {
              if (!isSameOrgContext(originOrg, activeSlugRef)) return;
              setSummarySyncError(true);
              refreshNotesIfSameOrg(originOrg);
            }
          }}
          onTaskProposalCreated={() => refreshNotesIfSameOrg(slug)}
          headingIdPrefix={headingIdPrefix}
          onJumpToHeading={handleJumpToHeading}
          onClose={onCloseInspector}
          activeTab={inspectorTab}
          onTabChange={onOpenInspectorTab}
          openCommentCount={openCommentCount}
          onOpenHistory={() => void openVersionHistory()}
          onOpenSaveTemplate={() => void openSaveTemplate()}
          onOpenStandardizeSop={() => setSopVyOpen(true)}
          onOpenProjectKickoff={() => setKickoffDialogOpen(true)}
          panelRef={inspectorElRef}
          entering={inspectorPresence.entering}
          closing={inspectorPresence.closing}
        />
      )}
    </div>
  );
}

export function resolveEnexPostImportSearch(
  result: Pick<EnexImportResult, 'noteIds' | 'notebookIds'>,
  targetNotebookId: string | null = null,
): NotesSearch {
  const targetNotebook =
    result.notebookIds.length === 1 && result.notebookIds[0]
      ? result.notebookIds[0]
      : result.notebookIds.length === 0
        ? targetNotebookId
        : null;
  if (result.noteIds.length === 1 && result.noteIds[0]) {
    return { list: 'mine', ...(targetNotebook ? { notebook: targetNotebook } : {}), note: result.noteIds[0] };
  }
  if (targetNotebook) {
    return { list: 'mine', notebook: targetNotebook };
  }
  return { list: 'mine' };
}

export function NotesPage() {
  const t = useTranslations('notes');
  const locale = useLocale();
  const f = useFormat();
  useScreenTitle(t('title'));
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const activePageSlugRef = useRef(slug);
  activePageSlugRef.current = slug;
  const search: NotesSearch = useSearch({ strict: false });
  const notesViewMode: NotesViewMode = search.view === 'governance' ? 'governance' : 'documents';
  const isGovernanceView = notesViewMode === 'governance';
  const view: NoteListView = search.list ?? 'mine';
  const [focusMode, setFocusMode] = useNotesFocusMode();
  const [inspectorOpen, setInspectorOpen] = useNotesInspectorOpen();
  const [inspectorTab, setInspectorTab] = useState<NoteInspectorTab>('outline');
  const [templatePickerOpen, setTemplatePickerOpen] = useState(false);
  const [railFilterOpen, setRailFilterOpen] = useState(false);
  const [q, setQ] = useState(search.q ?? '');
  // Back and forward change the address, and the search box follows it.
  useEffect(() => setQ(search.q ?? ''), [search.q]);
  const [created, setCreated] = useState<string | null>(null);
  const [focusBodyNoteId, setFocusBodyNoteId] = useState<string | null>(null);
  const [collapsedParents, setCollapsedParents] = useState<ReadonlySet<string>>(() => new Set());
  const toggleParentCollapse = (parentId: string) => {
    setCollapsedParents((prev) => {
      const next = new Set(prev);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  };
  const dailyPendingRef = useRef(false);
  const [createLockSlug, setCreateLockSlug] = useState<string | null>(null);
  const [dailyLockSlug, setDailyLockSlug] = useState<string | null>(null);
  const [treeSubpageLockSlug, setTreeSubpageLockSlug] = useState<string | null>(null);
  const [editorSubpageLockSlug, setEditorSubpageLockSlug] = useState<string | null>(null);
  const [templateCreatingSlug, setTemplateCreatingSlug] = useState<string | null>(null);
  const [meetingsHubCreatingSlug, setMeetingsHubCreatingSlug] = useState<string | null>(null);
  const [pendingCreatedNav, setPendingCreatedNav] = useState<{
    seq: number;
    targetNoteId: string;
    fromNoteId: string | undefined;
    originSlug: string;
  } | null>(null);
  const pendingNavSeqRef = useRef(0);
  const pendingNavFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeNoteIdRef = useRef(search.note);
  activeNoteIdRef.current = search.note;
  const [importOpen, setImportOpen] = useState(false);
  const [archiveImportOpen, setArchiveImportOpen] = useState(false);
  const [voiceCaptureOpen, setVoiceCaptureOpen] = useState(false);
  const go = (next: NotesSearch) => void navigate({ to: '/$slug/notes', params: { slug }, search: next });
  const navigateToCreatedNote = useCallback(
    (next: NotesSearch, targetNoteId: string) => {
      const originSlug = activePageSlugRef.current;
      const fromNoteId = activeNoteIdRef.current;
      const seq = ++pendingNavSeqRef.current;
      clearTimeout(pendingNavFallbackTimerRef.current);
      if (targetNoteId && fromNoteId !== targetNoteId) {
        setPendingCreatedNav({ seq, targetNoteId, fromNoteId, originSlug });
      } else {
        setPendingCreatedNav(null);
      }
      void Promise.resolve(navigate({ to: '/$slug/notes', params: { slug: originSlug }, search: next }))
        .then(() => {
          if (pendingNavSeqRef.current !== seq) return;
          pendingNavFallbackTimerRef.current = setTimeout(() => {
            setPendingCreatedNav((cur) => (cur?.seq === seq ? null : cur));
          }, 250);
        })
        .catch(() => {
          if (pendingNavSeqRef.current === seq) {
            clearTimeout(pendingNavFallbackTimerRef.current);
          }
          setPendingCreatedNav((cur) => (cur?.seq === seq ? null : cur));
        });
    },
    [navigate],
  );
  useEffect(() => () => clearTimeout(pendingNavFallbackTimerRef.current), []);
  useEffect(() => {
    if (pendingCreatedNav === null) return;
    if (
      pendingCreatedNav.originSlug !== slug ||
      search.note !== pendingCreatedNav.fromNoteId ||
      search.note === pendingCreatedNav.targetNoteId
    ) {
      clearTimeout(pendingNavFallbackTimerRef.current);
      setPendingCreatedNav(null);
    }
  }, [pendingCreatedNav, slug, search.note]);
  const handleEditorSubpageCreatingChange = useCallback((creating: boolean, originSlug?: string) => {
    const targetSlug = originSlug ?? activePageSlugRef.current;
    if (creating) {
      setEditorSubpageLockSlug(targetSlug);
    } else {
      setEditorSubpageLockSlug((cur) => (cur === targetSlug ? null : cur));
    }
  }, []);
  const handleTemplateCreatingChange = useCallback((creating: boolean, originSlug?: string) => {
    const targetSlug = originSlug ?? activePageSlugRef.current;
    if (creating) {
      flushOpenNoteSavers();
      setTemplateCreatingSlug(targetSlug);
    } else {
      setTemplateCreatingSlug((cur) => (cur === targetSlug ? null : cur));
    }
  }, []);
  const handleMeetingsHubCreatingChange = useCallback((creating: boolean, originSlug?: string) => {
    const targetSlug = originSlug ?? activePageSlugRef.current;
    if (creating) {
      flushOpenNoteSavers();
      setMeetingsHubCreatingSlug(targetSlug);
    } else {
      setMeetingsHubCreatingSlug((cur) => (cur === targetSlug ? null : cur));
    }
  }, []);

  // StrictMode-safe sidebar navigation sync (Wave 14D Slice 1, #6953):
  // Consumes pending selection set by ShellNav from another route and listens to live sidebar clicks.
  useEffect(() => {
    const pending = peekPendingNotesNav();
    if (pending) {
      clearPendingNotesNav();
      if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
        window.history.replaceState(window.history.state, '', buildNotesHref(slug, pending));
      }
      notifyNotesNavSelect(pending);
      void navigate({ to: '/$slug/notes', params: { slug }, search: searchForNotesNavSelection(pending, view), replace: true });
    }
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<NotesNavSelection>).detail;
      if (detail?.view) {
        void navigate({ to: '/$slug/notes', params: { slug }, search: searchForNotesNavSelection(detail, view), replace: true });
      }
    };
    window.addEventListener(NOTES_NAV_SELECT_EVENT, onSelect);
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(NOTES_NAV_SELECT_EVENT, onSelect);
      }
    };
  }, [navigate, slug, view]);

  // A tag, notebook, stack, bucket or SOP filter narrows the lists, not a search.
  const tag = search.q ? undefined : search.tag;
  const bucket = search.q || search.notebook || search.stack ? undefined : search.bucket;
  const sopFilter = search.q || view === 'trash' ? undefined : search.sop;
  const sopQueryFilter =
    sopFilter === 'sop'
      ? { docKind: 'sop' as const }
      : sopFilter === 'review_due'
        ? { docKind: 'sop' as const, sopStatus: 'review_due' as const }
        : {};
  const notebookFilter = search.q
    ? {}
    : search.notebook
      ? { notebookId: search.notebook }
      : search.stack
        ? { stackName: search.stack }
        : {};
  const backScope: Pick<NotesSearch, 'notebook' | 'stack' | 'bucket' | 'sop'> = {
    ...(search.notebook
      ? { notebook: search.notebook }
      : search.stack
        ? { stack: search.stack }
        : bucket
          ? { bucket }
          : {}),
    ...(sopFilter ? { sop: sopFilter } : {}),
  };
  const back: NotesSearch = search.q ? { q: search.q } : { list: view, ...backScope, ...(tag ? { tag } : {}) };

  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const writer = role !== undefined && role !== 'viewer';
  const notebooksQuery = useQuery({ ...orpc.notes.notebooks.list.queryOptions({ input: {} }), enabled: role !== undefined });
  const notebooksList = notebooksQuery.data?.notebooks ?? [];
  const [organizeOpen, setOrganizeOpen] = useState(false);
  const workspaceMoreBtnRef = useRef<HTMLButtonElement>(null);
  const [knowledgeQaOpen, setKnowledgeQaOpen] = useState(search.askVy === '1');
  const [knowledgeQaInitialQuestion, setKnowledgeQaInitialQuestion] = useState(
    search.askVy === '1' && search.askQ ? search.askQ : '',
  );
  const prevQaSlugRef = useRef(slug);
  const [wikiAuditOpen, setWikiAuditOpen] = useState(false);
  useEffect(() => {
    if (prevQaSlugRef.current !== slug) {
      prevQaSlugRef.current = slug;
      setKnowledgeQaOpen(search.askVy === '1');
      setKnowledgeQaInitialQuestion(search.askVy === '1' && search.askQ ? search.askQ : '');
      setVoiceCaptureOpen(false);
    }
    if (search.askVy === '1') {
      if (search.askQ) {
        setKnowledgeQaInitialQuestion(search.askQ);
      }
      setKnowledgeQaOpen(true);
      const { askVy: _ignored, askQ: _ignoredQ, ...rest } = search;
      void navigate({ to: '/$slug/notes', params: { slug }, search: rest, replace: true });
    }
  }, [search, navigate, slug]);
  // The whole list gives the tag chips; with a tag chosen, the filtered list is the one shown.
  const all = useQuery({ ...orpc.notes.list.queryOptions({ input: { view, ...notebookFilter, ...sopQueryFilter } }), enabled: !isGovernanceView && !search.q });
  const tagged = useQuery({ ...orpc.notes.list.queryOptions({ input: { view, ...notebookFilter, ...sopQueryFilter, tag: tag ?? '' } }), enabled: !isGovernanceView && !search.q && tag !== undefined });
  const list = tag ? tagged : all;
  const chips = tagCounts(all.data ?? []);
  const found = useQuery({ ...orpc.notes.search.queryOptions({ input: { q: search.q ?? '' } }), enabled: !isGovernanceView && Boolean(search.q) });
  const notes = search.q ? found : list;
  const visibleNotes = useMemo(() => {
    const rows = notes.data ?? [];
    if (!bucket) return rows;
    return rows.filter((n) => matchesNotesBucket(n, bucket));
  }, [notes.data, bucket]);
  const mineLinkable = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'mine' } }),
    enabled: !isGovernanceView && (Boolean(search.note) || bucket === 'meetings') && role !== undefined,
  });
  // Preview-only duplicate estimates capped at the notes.list schema max (200); the server import command checks all rows under lock.
  const importMineNotes = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'mine', limit: 200 } }),
    enabled: writer && (importOpen || archiveImportOpen),
  });
  const importArchivedNotes = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'archived', limit: 200 } }),
    enabled: writer && (importOpen || archiveImportOpen),
  });
  const existingPrivateNotesForImport = useMemo(() => {
    const active = importMineNotes.data ?? mineLinkable.data ?? (view === 'mine' ? all.data : undefined) ?? [];
    const archived = importArchivedNotes.data ?? (view === 'archived' ? all.data : undefined) ?? [];
    const byId = new Map<string, { title: string; notebookId: string | null }>();
    for (const item of [...active, ...archived]) {
      if (item.mine && item.visibility === 'private' && !byId.has(item.id)) {
        byId.set(item.id, { title: item.title, notebookId: item.notebookId ?? null });
      }
    }
    return [...byId.values()];
  }, [importMineNotes.data, importArchivedNotes.data, mineLinkable.data, view, all.data]);
  const sharedLinkable = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'shared' } }),
    enabled: !isGovernanceView && Boolean(search.note) && role !== undefined,
  });
  const linkableNotes = useMemo(() => {
    const byId = new Map<string, NoteSummary>();
    for (const item of mineLinkable.data ?? []) byId.set(item.id, item);
    for (const item of sharedLinkable.data ?? []) if (!byId.has(item.id)) byId.set(item.id, item);
    return [...byId.values()];
  }, [mineLinkable.data, sharedLinkable.data]);
  const summaryForOpenNote = useMemo(() => {
    const noteId = search.note;
    if (!noteId) return undefined;
    const liveOrg = readLiveOrgSlug();
    if (liveOrg !== undefined && liveOrg !== null && liveOrg !== slug) return undefined;
    for (const pool of [visibleNotes, all.data ?? [], linkableNotes]) {
      const match = pool.find((item) => item.id === noteId);
      if (match) return match;
    }
    return undefined;
  }, [search.note, slug, visibleNotes, all.data, linkableNotes]);
  const open = useQuery({
    ...orpc.notes.get.queryOptions({ input: { noteId: search.note ?? '' } }),
    enabled: !isGovernanceView && Boolean(search.note),
    placeholderData: () => {
      const liveOrg = readLiveOrgSlug();
      if (liveOrg !== undefined && liveOrg !== null && liveOrg !== slug) return undefined;
      return summaryForOpenNote ? buildNotePlaceholderFromSummary(summaryForOpenNote) : undefined;
    },
  });
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(queryClient);
  const isGovernanceViewRef = useRef(isGovernanceView);
  isGovernanceViewRef.current = isGovernanceView;
  const visibleNoteIdsRef = useRef<ReadonlySet<string>>(new Set());
  visibleNoteIdsRef.current = useMemo(() => new Set(visibleNotes.map((n) => n.id)), [visibleNotes]);
  const pendingPrefetchRef = useRef<{ id: string; org: string; epoch: number } | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);
  const listResetKey = `${view}|${search.q ?? ''}|${search.notebook ?? ''}|${search.stack ?? ''}|${bucket ?? ''}|${sopFilter ?? ''}|${tag ?? ''}`;

  const triggerNotePrefetch = useCallback(
    (
      noteId: string,
      expectedOrg: string,
      expectedEpoch: number,
      opts?: { ignoreInvalidatedWithinStaleTime?: boolean | undefined },
    ) => {
      if (!expectedOrg || activePageSlugRef.current !== expectedOrg) return Promise.resolve();
      if (getCacheEpoch(queryClient) !== expectedEpoch) return Promise.resolve();
      return prefetchNote(
        {
          queryClient,
          orgSlug: expectedOrg,
          getCurrentOrg: () => {
            if (getCacheEpoch(queryClient) !== expectedEpoch) return null;
            const live = readLiveOrgSlug();
            return live === undefined ? activePageSlugRef.current : live;
          },
          getQueryOptions: (id) => orpc.notes.get.queryOptions({ input: { noteId: id } }),
          getEpoch: () => getCacheEpoch(queryClient),
          ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
        },
        noteId,
      );
    },
    [],
  );

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((noteId) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (isGovernanceViewRef.current || noteId === activeNoteIdRef.current) return;
      if (!pending || pending.id !== noteId) return;
      void triggerNotePrefetch(noteId, pending.org, pending.epoch);
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerNotePrefetch]);

  const scheduleNotePrefetch = useCallback((noteId: string) => {
    if (isGovernanceViewRef.current || !noteId || noteId === activeNoteIdRef.current) return;
    if (!visibleNoteIdsRef.current.has(noteId)) return;
    const originOrg = activePageSlugRef.current;
    const liveOrg = readLiveOrgSlug();
    if (!originOrg || (liveOrg !== undefined && liveOrg !== originOrg)) return;
    pendingPrefetchRef.current = { id: noteId, org: originOrg, epoch: getCacheEpoch(queryClient) };
    prefetchSchedulerRef.current?.schedule(noteId);
  }, []);

  const cancelNotePrefetch = useCallback((noteId?: string) => {
    if (noteId === undefined || pendingPrefetchRef.current?.id === noteId) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(noteId);
  }, []);

  useEffect(() => {
    pendingPrefetchRef.current = null;
    prefetchSchedulerRef.current?.cancel();
  }, [slug, cacheEpoch, search.note, isGovernanceView, listResetKey]);

  const resolveNoteRowFromEvent = (target: EventTarget | null): { row: Element; noteId: string } | null => {
    if (typeof Element === 'undefined' || !(target instanceof Element)) return null;
    const row = target.closest('a[data-testid="note-row"]');
    if (!row) return null;
    const noteId = extractNoteIdFromRowHref(row.getAttribute('href'));
    if (!noteId || !visibleNoteIdsRef.current.has(noteId)) return null;
    return { row, noteId };
  };

  const listReadyForWarm = !notes.isPending && !notes.isFetching && !notes.error && Array.isArray(notes.data);
  const activeNoteReadyForWarm =
    !search.note ||
    (!open.isPending && !open.isPlaceholderData && !open.isFetching && (open.data !== undefined || Boolean(open.error)));
  const idleWarmIds = useMemo(
    () => selectIdleWarmNoteIds(visibleNotes, search.note),
    [visibleNotes, search.note],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;

  useEffect(() => {
    if (isGovernanceView || !listReadyForWarm || !activeNoteReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(queryClient);
    const liveOrg = readLiveOrgSlug();
    if (!originSlug || (liveOrg !== undefined && liveOrg !== originSlug)) return;

    const handle = scheduleIdleNoteWarm({
      noteIds: targets,
      isCancelled: () => {
        if (isGovernanceViewRef.current) return true;
        if (activePageSlugRef.current !== originSlug) return true;
        if (getCacheEpoch(queryClient) !== originEpoch) return true;
        const live = readLiveOrgSlug();
        return live !== undefined && live !== originSlug;
      },
      onWarm: (targetId) => {
        if (targetId === activeNoteIdRef.current) return;
        // Skip invalidated-but-recently-fetched notes during idle warming so autosaving
        // the active note (which invalidates `orpc.notes.key()`) does not re-fetch unrelated bodies.
        return triggerNotePrefetch(targetId, originSlug, originEpoch, {
          ignoreInvalidatedWithinStaleTime: true,
        });
      },
    });
    return () => handle.cancel();
  }, [
    isGovernanceView,
    listReadyForWarm,
    activeNoteReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    listResetKey,
    search.note,
    idleWarmKey,
    triggerNotePrefetch,
  ]);
  const emptyInspectorElRef = useRef<HTMLElement>(null);
  const emptyInspectorPresence = useAnimatedPresence(
    !focusMode && inspectorOpen && !(search.note && open.data),
    emptyInspectorElRef,
  );
  const hubExistingNotes = useMemo(() => {
    const byId = new Map<string, NoteSummary>();
    for (const item of all.data ?? []) byId.set(item.id, item);
    for (const item of linkableNotes) if (!byId.has(item.id)) byId.set(item.id, item);
    return [...byId.values()];
  }, [all.data, linkableNotes]);
  const selectedNotebookObj = search.notebook && search.notebook !== 'unfiled' ? notebooksList.find((b) => b.id === search.notebook) : undefined;
  const today = todayLocalDate(browserTimeZone());
  const unfilteredMineNotes = view === 'mine' && !search.notebook && !search.stack ? all.data : undefined;
  const loadedMineNotes = mineLinkable.data ?? unfilteredMineNotes ?? [];
  const existingTodayDailyNote = useMemo(
    () => findTodayDailyNote(loadedMineNotes, today),
    [loadedMineNotes, today],
  );
  const dailyNote = useMutation({
    networkMode: 'always',
    mutationFn: async () => {
      const currentToday = todayLocalDate(browserTimeZone());
      let pool: readonly NoteSummary[] = loadedMineNotes;
      try {
        pool = await queryClient.fetchQuery({
          ...orpc.notes.list.queryOptions({ input: { view: 'mine', limit: 200 } }),
          staleTime: 5_000,
          networkMode: 'always',
        });
      } catch {
        pool = loadedMineNotes;
      }
      const existing = findTodayDailyNote(pool, currentToday);
      if (existing) {
        return { noteId: existing.id, created: false, list: listOfNote(existing, view) };
      }
      if (!writer) return null;
      const payload = buildDailyNotePayload(currentToday, locale.startsWith('en') ? 'en' : 'vi');
      const done = await client.notes.create(payload);
      return { noteId: done.noteId, created: true, list: 'mine' as NoteListView };
    },
    onMutate: () => {
      const originOrg = slug;
      setDailyLockSlug(originOrg);
      flushOpenNoteSavers();
      return { originOrg };
    },
    onSuccess: (result, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!result || !isSameOrgContext(originOrg, activePageSlugRef)) return;
      setCreated(null);
      setFocusBodyNoteId(result.noteId);
      if (result.created) {
        void refreshNotes();
        toast(t('dailyNote.createdToast'), 'success');
      }
      navigateToCreatedNote({ list: result.list, ...(bucket ? { bucket } : {}), note: result.noteId }, result.noteId);
    },
    onSettled: (_data, _err, _vars, context) => {
      dailyPendingRef.current = false;
      const originOrg = context?.originOrg ?? slug;
      setDailyLockSlug((cur) => (cur === originOrg ? null : cur));
    },
  });
  const showDailyTodayAction = role !== undefined && (writer || existingTodayDailyNote !== null);
  const create = useMutation({
    networkMode: 'always',
    mutationFn: () => client.notes.create({ title: t('newTitle'), ...(selectedNotebookObj ? { notebookId: selectedNotebookObj.id } : {}) }),
    onMutate: () => {
      const originOrg = slug;
      setCreateLockSlug(originOrg);
      flushOpenNoteSavers();
      return { originOrg };
    },
    onSuccess: (done, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activePageSlugRef)) return;
      void refreshNotes();
      setFocusBodyNoteId(null);
      setCreated(done.noteId);
      navigateToCreatedNote(
        { list: 'mine', ...(selectedNotebookObj ? { notebook: selectedNotebookObj.id } : {}), note: done.noteId },
        done.noteId,
      );
    },
    onSettled: (_data, _err, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      setCreateLockSlug((cur) => (cur === originOrg ? null : cur));
    },
  });
  const createTreeSubpage = useMutation({
    networkMode: 'always',
    mutationFn: (parent: NoteSummary) =>
      client.notes.create({
        title: t('wiki.subpageDefaultTitle'),
        visibility: parent.visibility,
        ...(parent.visibility === 'org' && parent.editableByOrg === true ? { editableByOrg: true } : {}),
        parentNoteId: parent.id,
        ...(parent.notebookId ? { notebookId: parent.notebookId } : {}),
      }),
    onMutate: () => {
      const originOrg = slug;
      setTreeSubpageLockSlug(originOrg);
      flushOpenNoteSavers();
      return { originOrg };
    },
    onSuccess: (done, parent, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activePageSlugRef)) return;
      setCollapsedParents((prev) => {
        if (!prev.has(parent.id)) return prev;
        const next = new Set(prev);
        next.delete(parent.id);
        return next;
      });
      void refreshNotes();
      toast(t('wiki.subpageCreatedToast'), 'success');
      const targetList: NoteListView = parent.visibility === 'org' ? 'shared' : 'mine';
      setCreated(done.noteId);
      setFocusBodyNoteId(null);
      navigateToCreatedNote({ list: targetList, ...backScope, note: done.noteId }, done.noteId);
    },
    onError: (err, _parent, context) => {
      const originOrg = context?.originOrg ?? slug;
      if (!isSameOrgContext(originOrg, activePageSlugRef)) return;
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, context) => {
      const originOrg = context?.originOrg ?? slug;
      setTreeSubpageLockSlug((cur) => (cur === originOrg ? null : cur));
    },
  });
  const navigatingToCreatedNote =
    pendingCreatedNav !== null &&
    pendingCreatedNav.originSlug === slug &&
    search.note === pendingCreatedNav.fromNoteId &&
    search.note !== pendingCreatedNav.targetNoteId;
  const creatingInFlight =
    createLockSlug === slug ||
    dailyLockSlug === slug ||
    treeSubpageLockSlug === slug ||
    editorSubpageLockSlug === slug ||
    templateCreatingSlug === slug ||
    meetingsHubCreatingSlug === slug;
  const creatingNote = creatingInFlight || navigatingToCreatedNote;
  const handleOpenTodayDailyNote = () => {
    if (dailyPendingRef.current || creatingNote) return;
    if (!writer && !existingTodayDailyNote) return;
    dailyPendingRef.current = true;
    dailyNote.mutate();
  };
  const newButton = writer ? (
    <Button
      size="sm"
      loading={create.isPending}
      disabled={creatingNote}
      onClick={() => {
        if (creatingNote) return;
        create.mutate();
      }}
      className="max-md:min-h-11"
    >
      {t('new')}
    </Button>
  ) : undefined;
  // My own notes and to-dos, whole, as a file (#1678): whoever has a role in the org, a viewer who once wrote notes too.
  // Edits still waiting to save go first (a failed save shows in its editor; the file then has the saved text).
  const exportMine = useMutation({
    mutationFn: async (_format: 'md' | 'json') => {
      await Promise.allSettled([...openSavers].map((s) => s.flush()));
      return client.notes.exportMine({});
    },
  });
  const download = async (format: 'md' | 'json') => {
    const data = await exportMine.mutateAsync(format);
    // The org and the day on this device's clock in the name, so files of two orgs or two days never clash.
    const name = `${t('export.fileName')}-${slug}-${new Date().toLocaleDateString('sv-SE')}`;
    if (format === 'json') {
      saveText(`${name}.json`, `${JSON.stringify(data, null, 2)}\n`, 'application/json');
      return;
    }
    const words = {
      heading: t('export.heading'),
      exportedAt: t('export.exportedAt'),
      notes: t('export.notes'),
      notebooks: t('export.notebooks'),
      notebook: t('export.notebook'),
      stack: t('export.stack'),
      todos: t('export.todos'),
      todoLists: t('export.todoLists'),
      templates: t('export.templates'),
      templateTitle: t('templates.titleLabel'),
      private: t('export.private'),
      shared: t('export.shared'),
      tags: t('export.tags'),
      priority: t('export.priority'),
      list: t('export.list'),
      sections: t('export.sections'),
      pinned: t('export.pinned'),
      archived: t('export.archived'),
      trashed: t('export.trashed'),
      created: t('export.created'),
      updated: t('export.updated'),
      links: t('export.links'),
      status: { open: t('export.status.open'), done: t('export.status.done'), handed_over: t('export.status.handed_over'), cancelled: t('export.status.cancelled') },
      due: t('export.due'),
      remind: t('export.remind'),
      done: t('export.done'),
      truncated: t('export.truncated'),
    };
    saveText(`${name}.md`, notesMarkdown(data, words), 'text/markdown;charset=utf-8');
  };
  const handleOpenInspectorTab = (tab: NoteInspectorTab) => {
    if (focusMode) {
      setFocusMode(false);
    }
    setInspectorTab(tab);
    setInspectorOpen(true);
  };
  const handleCloseInspector = useCallback(() => setInspectorOpen(false), [setInspectorOpen]);
  const activeFilterCount = (sopFilter ? 1 : 0) + (tag ? 1 : 0);

  return (
    <div data-testid="notes-workspace" data-focus-mode={focusMode ? 'true' : 'false'} className="flex min-w-0 flex-col">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-2.5 md:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="truncate text-base font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <SegmentedControl<NotesViewMode>
            size="sm"
            value={notesViewMode}
            onValueChange={(next) => go(next === 'governance' ? { view: 'governance' } : { list: view })}
            aria-label={t('governance.modeSwitcherLabel')}
            data-testid="notes-view-mode-switcher"
          >
            <SegmentedControlItem value="documents" data-testid="notes-mode-documents">
              <ProjectIcon name="file" className="size-3.5" />
              <span>{t('governance.modeDocuments')}</span>
            </SegmentedControlItem>
            <SegmentedControlItem value="governance" data-testid="notes-mode-governance">
              <ProjectIcon name="checklist" className="size-3.5" />
              <span>{t('governance.modeGovernance')}</span>
            </SegmentedControlItem>
          </SegmentedControl>
          {!isGovernanceView && bucket && (
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground">
              <span>{t(`workspace.buckets.${bucket}`)}</span>
              <button
                type="button"
                onClick={() => go({ list: view, ...(tag ? { tag } : {}) })}
                aria-label={t('workspace.clearBucket')}
                className="inline-flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11"
              >
                <ProjectIcon name="remove" className="size-3" />
              </button>
            </span>
          )}
        </div>
        {role !== undefined && (
          <div className="flex flex-wrap items-center gap-1.5">
            {writer && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setVoiceCaptureOpen(true)}
                data-testid="notes-voice-capture-btn"
                className="gap-1.5 max-md:min-h-11"
              >
                <VoiceMicIcon className="size-3.5" />
                <span>{t('voiceCapture.button')}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setKnowledgeQaOpen(true)}
              data-testid="notes-ask-vy-btn"
              className="gap-1.5 max-md:min-h-11"
            >
              <ProjectIcon name="sparkles" className="size-3.5" />
              <span>{t('knowledgeQa.triggerButton')}</span>
            </Button>
            {(writer || showDailyTodayAction) && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      size="sm"
                      loading={creatingInFlight}
                      disabled={creatingNote}
                      data-testid="notes-new-menu-btn"
                      className="gap-1 max-md:min-h-11"
                    />
                  }
                >
                  <span>{t('workspace.newMenuButton')}</span>
                  <ProjectIcon name="arrowDown" className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-56 max-w-[calc(100vw-2rem)]"
                  data-testid="notes-new-menu"
                >
                  {writer && (
                    <DropdownMenuItem
                      disabled={creatingNote}
                      onClick={() => {
                        if (creatingNote) return;
                        create.mutate();
                      }}
                      data-testid="notes-new-blank-btn"
                      className="max-md:min-h-11"
                    >
                      <ProjectIcon name="plus" className="size-3.5" />
                      <span>{t('workspace.newBlank')}</span>
                    </DropdownMenuItem>
                  )}
                  {writer && (
                    <DropdownMenuItem
                      disabled={creatingNote}
                      onClick={() => {
                        if (creatingNote) return;
                        setTemplatePickerOpen(true);
                      }}
                      data-testid="notes-new-from-template"
                      className="max-md:min-h-11"
                    >
                      <ProjectIcon name="template" className="size-3.5" />
                      <span>{t('workspace.newFromTemplate')}</span>
                    </DropdownMenuItem>
                  )}
                  {showDailyTodayAction && (
                    <DropdownMenuItem
                      disabled={creatingNote}
                      onClick={handleOpenTodayDailyNote}
                      data-testid="notes-daily-today-btn"
                      className="max-md:min-h-11"
                    >
                      <ProjectIcon name="calendar" className="size-3.5" />
                      <span>{t('dailyNote.todayButton')}</span>
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    ref={workspaceMoreBtnRef}
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={t('workspace.moreActions')}
                    data-testid="notes-workspace-more-btn"
                    className="max-md:min-h-11 max-md:min-w-11"
                  />
                }
              >
                <span aria-hidden="true">···</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="w-60 max-w-[calc(100vw-2rem)]"
                data-testid="notes-workspace-more-menu"
              >
                {writer && (
                  <DropdownMenuItem
                    onClick={() => setArchiveImportOpen(true)}
                    data-testid="notes-import-archive-btn"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="upload" className="size-3.5" />
                    <span>{t('archiveImport.button')}</span>
                  </DropdownMenuItem>
                )}
                {writer && (
                  <DropdownMenuItem
                    onClick={() => setImportOpen(true)}
                    data-testid="notes-import-enex-btn"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="upload" className="size-3.5" />
                    <span>{t('import.button')}</span>
                  </DropdownMenuItem>
                )}
                {writer && (
                  <DropdownMenuItem
                    onClick={() => setOrganizeOpen((v) => !v)}
                    data-testid="notes-vy-organize-btn"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="sparkles" className="size-3.5" />
                    <span>{t('vyOrganizer.button')}</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  onClick={() => setWikiAuditOpen(true)}
                  data-testid="notes-wiki-audit-btn"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="checklist" className="size-3.5" />
                  <span>{t('wikiAudit.triggerButton')}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={exportMine.isPending}
                  onClick={() => void download('md').catch(() => undefined)}
                  data-testid="notes-export-all-md"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="download" className="size-3.5" />
                  <span>{t('workspace.exportMarkdown')}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={exportMine.isPending}
                  onClick={() => void download('json').catch(() => undefined)}
                  data-testid="notes-export-all-json"
                  className="max-md:min-h-11"
                >
                  <ProjectIcon name="download" className="size-3.5" />
                  <span>{t('workspace.exportJson')}</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </header>
      {writer && (
        <NewFromTemplateButton
          hideTrigger
          open={templatePickerOpen}
          onOpenChange={setTemplatePickerOpen}
          slug={slug}
          role={role}
          onCreatingChange={handleTemplateCreatingChange}
          onCreated={(noteId) => {
            setCreated(noteId);
            navigateToCreatedNote({ list: 'mine', note: noteId }, noteId);
          }}
        />
      )}
      {writer && organizeOpen && (
        <div className="px-4 md:px-6">
          <Suspense fallback={null}>
            <LazyNotesVyOrganizerPanel
              slug={slug}
              open={organizeOpen}
              notebooks={notebooksList}
              triggerRef={workspaceMoreBtnRef}
              onClose={() => setOrganizeOpen(false)}
            />
          </Suspense>
        </div>
      )}
      {create.error && (
        <div className="px-4 pt-2 md:px-6">
          <ErrorText>{errorMessage(create.error)}</ErrorText>
        </div>
      )}
      {dailyNote.error && (
        <div className="px-4 pt-2 md:px-6">
          <ErrorText>{errorMessage(dailyNote.error)}</ErrorText>
        </div>
      )}
      {exportMine.error && (
        <div className="px-4 pt-2 md:px-6">
          <ErrorText>{errorMessage(exportMine.error)}</ErrorText>
        </div>
      )}
      {isGovernanceView ? (
        <Suspense fallback={<ListSkeleton rows={4} />}>
          <LazyNotesGovernancePanel
            slug={slug}
            role={role}
            todayIso={today}
            onOpenNote={(note) => go({ list: listOfNote(note, undefined), note: note.id })}
            onSubpageCreated={(noteId, targetList) => {
              setCreated(noteId);
              setFocusBodyNoteId(null);
              go({ list: targetList, note: noteId });
            }}
            onCreateNote={
              writer
                ? () => {
                    if (creatingNote) return;
                    create.mutate();
                  }
                : undefined
            }
            onSwitchToDocuments={() => go({ list: view })}
            onboardingAdvisorSlot={
              writer ? (
                <NoteWikiSopAdvisorTrigger
                  slug={slug}
                  compact
                  onOpenNote={(noteId) => go({ list: 'shared', note: noteId })}
                  onDraftCreated={(noteId) => {
                    setCreated(noteId);
                    setFocusBodyNoteId(null);
                  }}
                />
              ) : undefined
            }
          />
        </Suspense>
      ) : (
      <div className="flex min-h-[calc(100dvh-6.5rem)] min-w-0 flex-col overflow-x-clip lg:flex-row">
        {!focusMode && (
          <section
            data-testid="notes-note-list"
            aria-label={t('listLabel')}
            className={cn(
              'w-full shrink-0 border-b border-border p-4 lg:w-72 lg:border-r lg:border-b-0 xl:w-80',
              search.note ? 'hidden lg:block' : 'block',
            )}
          >
            <form
              role="search"
              onSubmit={(e) => {
                e.preventDefault();
                go(q.trim() ? { q: q.trim() } : { list: view, ...(tag ? { tag } : {}) });
              }}
            >
              <label htmlFor="notes-search" className="sr-only">
                {t('search')}
              </label>
              <Input id="notes-search" type="search" value={q} placeholder={t('search')} onChange={(e) => setQ(e.target.value)} />
            </form>
            {!search.q && (
              <div className="mt-2.5 flex items-center gap-1.5">
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        aria-label={`${t(`views.${view}`)}: ${t('rail.scopeLabel')}`}
                        data-testid="notes-scope-trigger"
                        className="min-w-0 flex-1 justify-between gap-1.5 max-md:min-h-11"
                      />
                    }
                  >
                    <span className="truncate">{t(`views.${view}`)}</span>
                    <ProjectIcon name="arrowDown" className="size-3.5 text-muted-foreground" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="start"
                    className="w-56 max-w-[calc(100vw-2rem)]"
                    data-testid="notes-scope-menu"
                  >
                    <DropdownMenuRadioGroup
                      value={view}
                      onValueChange={(v) => go({ list: v as NoteListView, ...backScope, ...(tag ? { tag } : {}) })}
                    >
                      {NOTE_LIST_VIEWS.map((v) => (
                        <DropdownMenuRadioItem
                          key={v}
                          value={v}
                          data-testid={`notes-scope-option-${v}`}
                          className="max-md:min-h-11"
                        >
                          {t(`views.${v}`)}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>

                {(view !== 'trash' || chips.length > 0 || tag) && (
                  <Popover open={railFilterOpen} onOpenChange={setRailFilterOpen}>
                    <PopoverTrigger
                      render={
                        <Button
                          type="button"
                          variant={activeFilterCount > 0 ? 'secondary' : 'outline'}
                          size="sm"
                          data-testid="notes-filter-trigger"
                          className="shrink-0 gap-1.5 max-md:min-h-11"
                        />
                      }
                    >
                      <ProjectIcon name="filters" className="size-3.5" />
                      <span>
                        {activeFilterCount > 0
                          ? t('rail.filterCount', { count: String(activeFilterCount) })
                          : t('rail.filterButton')}
                      </span>
                    </PopoverTrigger>
                    <PopoverContent
                      align="end"
                      aria-label={t('rail.filterPopoverLabel')}
                      className="w-72 max-w-[calc(100vw-2rem)] space-y-3 p-3"
                      data-testid="notes-filter-popover"
                    >
                      {view !== 'trash' && (
                        <div
                          role="group"
                          aria-label={t('sop.filterLabel')}
                          data-testid="notes-sop-filter-bar"
                          className="space-y-1.5"
                        >
                          <p className="text-xs font-medium text-muted-foreground">{t('sop.filterLabel')}</p>
                          <div className="flex flex-wrap gap-1.5">
                            <Button
                              type="button"
                              size="xs"
                              variant={sopFilter === 'sop' ? 'default' : 'outline'}
                              aria-pressed={sopFilter === 'sop'}
                              onClick={() => {
                                const { sop: _prev, ...restScope } = backScope;
                                go({
                                  list: view,
                                  ...restScope,
                                  ...(sopFilter === 'sop' ? {} : { sop: 'sop' }),
                                  ...(tag ? { tag } : {}),
                                });
                              }}
                              data-testid="notes-filter-sop"
                              className="rounded-full max-md:min-h-11"
                            >
                              {t('sop.filterSop')}
                            </Button>
                            <Button
                              type="button"
                              size="xs"
                              variant={sopFilter === 'review_due' ? 'default' : 'outline'}
                              aria-pressed={sopFilter === 'review_due'}
                              onClick={() => {
                                const { sop: _prev, ...restScope } = backScope;
                                go({
                                  list: view,
                                  ...restScope,
                                  ...(sopFilter === 'review_due' ? {} : { sop: 'review_due' }),
                                  ...(tag ? { tag } : {}),
                                });
                              }}
                              data-testid="notes-filter-review-due"
                              className="rounded-full max-md:min-h-11"
                            >
                              {t('sop.filterReviewDue')}
                            </Button>
                          </div>
                        </div>
                      )}
                      {(chips.length > 0 || tag) && (
                        <div
                          role="group"
                          aria-label={t('tagFilter')}
                          data-testid="notes-tag-filter-bar"
                          className="space-y-1.5"
                        >
                          <p className="text-xs font-medium text-muted-foreground">{t('tagFilter')}</p>
                          <div className="flex max-h-40 flex-wrap gap-1 overflow-y-auto">
                            {(tag && !chips.some((c) => c.tag === tag) ? [{ tag, count: 0 }, ...chips] : chips).map((c) => (
                              <Button
                                key={c.tag}
                                type="button"
                                variant={c.tag === tag ? 'default' : 'outline'}
                                size="sm"
                                className="h-auto rounded-full px-2.5 py-1 text-xs max-md:min-h-11"
                                aria-pressed={c.tag === tag}
                                onClick={() => go({ list: view, ...backScope, ...(c.tag === tag ? {} : { tag: c.tag }) })}
                              >
                                {c.tag}
                              </Button>
                            ))}
                          </div>
                        </div>
                      )}
                      {activeFilterCount > 0 && (
                        <div className="border-t border-border pt-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const { sop: _prev, ...restScope } = backScope;
                              go({ list: view, ...restScope });
                              setRailFilterOpen(false);
                            }}
                            data-testid="notes-filter-clear"
                            className="w-full justify-center max-md:min-h-11"
                          >
                            {t('rail.clearFilters')}
                          </Button>
                        </div>
                      )}
                    </PopoverContent>
                  </Popover>
                )}
              </div>
            )}
            {!search.q && activeFilterCount > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1" data-testid="notes-active-filters">
                {sopFilter && (
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      const { sop: _prev, ...restScope } = backScope;
                      go({ list: view, ...restScope, ...(tag ? { tag } : {}) });
                    }}
                    className="gap-1 rounded-full max-md:min-h-11"
                  >
                    <span>{sopFilter === 'sop' ? t('sop.filterSop') : t('sop.filterReviewDue')}</span>
                    <ProjectIcon name="remove" className="size-3" />
                  </Button>
                )}
                {tag && (
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    onClick={() => go({ list: view, ...backScope })}
                    className="gap-1 rounded-full max-md:min-h-11"
                  >
                    <span>#{tag}</span>
                    <ProjectIcon name="remove" className="size-3" />
                  </Button>
                )}
              </div>
            )}
            {search.q && (
              <p className="mt-3 text-xs text-subtle-foreground">
                {t('searchingFor', { q: search.q })}{' '}
                <button
                  type="button"
                  className="inline-flex items-center text-link underline max-md:min-h-11"
                  onClick={() => go({ list: view })}
                >
                  {t('clearSearch')}
                </button>
              </p>
            )}
            {!search.q && bucket === 'daily' && showDailyTodayAction && (
              <div
                data-testid="notes-daily-bucket-header"
                className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 p-2.5"
              >
                <p className="min-w-0 flex-1 text-xs text-foreground">{t('dailyNote.bucketHeading')}</p>
                <Button
                  type="button"
                  size="xs"
                  loading={dailyNote.isPending}
                  disabled={creatingNote}
                  onClick={handleOpenTodayDailyNote}
                  data-testid="notes-daily-bucket-today-btn"
                  className="shrink-0 max-md:min-h-11"
                >
                  {t('dailyNote.todayButton')}
                </Button>
              </div>
            )}
            {!search.q && bucket === 'meetings' && writer && view !== 'trash' && (
              <Suspense fallback={<ListSkeleton rows={2} />}>
                <LazyNotesMeetingsHub
                  slug={slug}
                  writer={writer}
                  inTrash={false}
                  existingNotes={hubExistingNotes}
                  notebooks={notebooksList}
                  defaultNotebookId={selectedNotebookObj?.id ?? null}
                  creationDisabled={creatingNote}
                  onCreatingChange={handleMeetingsHubCreatingChange}
                  onOpenNote={(noteId, opts) =>
                    navigateToCreatedNote(
                      {
                        list: opts?.visibility === 'org' ? 'shared' : 'mine',
                        ...(opts?.notebookId ? { notebook: opts.notebookId } : { bucket: 'meetings' }),
                        note: noteId,
                      },
                      noteId,
                    )
                  }
                  onTranscriptNoteCreated={(created) =>
                    navigateToCreatedNote(
                      {
                        list: created.visibility === 'org' ? 'shared' : 'mine',
                        ...(created.notebookId ? { notebook: created.notebookId } : { bucket: 'meetings' }),
                        note: created.noteId,
                      },
                      created.noteId,
                    )
                  }
                />
              </Suspense>
            )}
            <div
              className="mt-3"
              onPointerOver={(e) => {
                if (e.pointerType === 'touch') return;
                const found = resolveNoteRowFromEvent(e.target);
                if (!found) return;
                if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.row.contains(e.relatedTarget)) {
                  return;
                }
                if (found.noteId !== search.note) scheduleNotePrefetch(found.noteId);
              }}
              onPointerOut={(e) => {
                const found = resolveNoteRowFromEvent(e.target);
                if (!found) return;
                if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.row.contains(e.relatedTarget)) {
                  return;
                }
                cancelNotePrefetch(found.noteId);
              }}
              onPointerLeave={() => cancelNotePrefetch()}
              onFocus={(e) => {
                const found = resolveNoteRowFromEvent(e.target);
                if (!found) return;
                if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.row.contains(e.relatedTarget)) {
                  return;
                }
                if (found.noteId !== search.note) scheduleNotePrefetch(found.noteId);
              }}
              onBlur={(e) => {
                const found = resolveNoteRowFromEvent(e.target);
                if (!found) return;
                if (typeof Node !== 'undefined' && e.relatedTarget instanceof Node && found.row.contains(e.relatedTarget)) {
                  return;
                }
                cancelNotePrefetch(found.noteId);
              }}
              onClickCapture={(e) => {
                if (resolveNoteRowFromEvent(e.target)) cancelNotePrefetch();
              }}
            >
              {notes.error && <LoadError error={notes.error} refetch={notes.refetch} isFetching={notes.isFetching} />}
              {notes.isPending && !notes.error ? (
                <ListSkeleton />
              ) : notes.data && visibleNotes.length === 0 ? (
                <Empty
                  title={
                    search.q
                      ? t('searchEmpty')
                      : bucket
                        ? t('workspace.bucketEmpty', { bucket: t(`workspace.buckets.${bucket}`) })
                        : tag
                          ? t('tagEmpty', { tag })
                          : t('emptyTitle')
                  }
                  hint={t('emptyScreenHint')}
                  action={
                    search.q || tag
                      ? undefined
                      : bucket === 'daily' && showDailyTodayAction
                        ? (
                            <Button
                              type="button"
                              size="sm"
                              loading={dailyNote.isPending}
                              disabled={creatingNote}
                              onClick={handleOpenTodayDailyNote}
                              className="max-md:min-h-11"
                            >
                              {t('dailyNote.todayButton')}
                            </Button>
                          )
                        : newButton
                  }
                />
              ) : (
                <NoteSubpageTreeList
                  notes={visibleNotes}
                  slug={slug}
                  back={back}
                  activeNoteId={search.note}
                  collapsedParents={collapsedParents}
                  onToggleParent={toggleParentCollapse}
                  canCreateSubpage={(n) =>
                    writer &&
                    n.deletedAt === null &&
                    (n.mine || (n.visibility === 'org' && (n.editableByOrg === true || role === 'owner' || role === 'admin')))
                  }
                  creatingParentId={
                    createTreeSubpage.isPending
                      ? (createTreeSubpage.variables?.id ?? null)
                      : creatingNote
                        ? '__creating__'
                        : null
                  }
                  onCreateSubpage={(parent) => {
                    if (creatingNote) return;
                    createTreeSubpage.mutate(parent);
                  }}
                  renderMeta={(n) => {
                    const primaryBadge =
                      n.docKind === 'sop' ? (
                        <NoteSopBadge note={n} />
                      ) : n.visibility === 'org' && n.editableByOrg ? (
                        <Badge variant="secondary" data-testid="note-row-wiki-badge">
                          {t('wiki.badge')}
                        </Badge>
                      ) : n.sourceMeetingId ? (
                        <Badge variant="outline" data-testid="note-meeting-badge">
                          {t('meetingOrigin.badge')}
                        </Badge>
                      ) : n.tainted ? (
                        <Badge variant="proposal">{t('aiBadge')}</Badge>
                      ) : n.pinned ? (
                        <Badge variant="secondary">{t('pinnedBadge')}</Badge>
                      ) : n.visibility === 'org' ? (
                        <VisibilityBadge note={n} />
                      ) : null;
                    return (
                      <>
                        {primaryBadge}
                        <span>{f.date(n.updatedAt)}</span>
                      </>
                    );
                  }}
                />
              )}
            </div>
            {!search.q && role !== undefined && (
              <NotebooksSidebar
                slug={slug}
                canWrite={writer}
                notebooks={notebooksList}
                allCount={notebooksQuery.data?.allCount ?? (all.data?.length ?? 0)}
                unfiledCount={notebooksQuery.data?.unfiledCount ?? 0}
                selectedNotebook={search.notebook}
                selectedStack={search.stack}
                selectedBucket={bucket === 'daily' || bucket === 'meetings' ? bucket : undefined}
                onSelectFilter={(filter) => go({ list: view, ...filter, ...(tag ? { tag } : {}) })}
                onSelectBucket={(nextBucket) => go({ list: view, bucket: nextBucket, ...(tag ? { tag } : {}) })}
                advisorSlot={
                  writer && selectedNotebookObj?.visibility === 'org' ? (
                    <NoteWikiSopAdvisorTrigger
                      slug={slug}
                      notebookId={selectedNotebookObj.id}
                      notebookName={selectedNotebookObj.name}
                      compact
                      onOpenNote={(noteId) => go({ list: 'shared', note: noteId })}
                      onDraftCreated={(noteId) => {
                        setCreated(noteId);
                        setFocusBodyNoteId(null);
                      }}
                    />
                  ) : undefined
                }
              />
            )}
          </section>
        )}
        {search.note && open.data ? (
          <Editor
            key={`${slug}:${open.data.id}`}
            note={open.data}
            loadingBody={open.isPlaceholderData}
            creatingNote={creatingNote}
            onCreatingChange={handleEditorSubpageCreatingChange}
            slug={slug}
            role={role}
            currentUserId={me.data?.userId}
            back={back}
            focusTitle={created === open.data.id}
            focusBody={focusBodyNoteId === open.data.id}
            focusMode={focusMode}
            inspectorOpen={inspectorOpen}
            inspectorTab={inspectorTab}
            onToggleFocusMode={() => setFocusMode(!focusMode)}
            onOpenInspectorTab={handleOpenInspectorTab}
            onCloseInspector={handleCloseInspector}
            onTag={(tagVal) => go({ list: listOfNote(open.data, search.q ? undefined : search.list), ...backScope, tag: tagVal })}
            onSubpageCreated={(noteId, targetList) => {
              setCreated(noteId);
              setFocusBodyNoteId(null);
              navigateToCreatedNote({ list: targetList, ...backScope, note: noteId }, noteId);
            }}
            notebooks={notebooksList}
            linkableNotes={linkableNotes}
          />
        ) : (
          <div className="flex min-w-0 flex-1 flex-col overflow-x-clip lg:flex-row">
            <section
              data-testid="notes-editor-pane"
              aria-label={t('noteLabel')}
              className={cn(
                'min-w-0 flex-1 px-4 py-5 md:px-8',
                !search.note && !focusMode ? 'hidden lg:block' : 'block',
              )}
            >
              <div className={cn('w-full', focusMode ? 'mx-auto max-w-3xl' : 'mx-auto max-w-4xl')}>
                <div className="mb-3 flex items-center justify-between gap-2">
                  {search.note && !focusMode ? (
                    <Link to="/$slug/notes" params={{ slug }} search={back} className="inline-flex min-h-11 items-center text-sm text-link underline lg:hidden">
                      {t('back')}
                    </Link>
                  ) : (
                    <span />
                  )}
                  <Button
                    type="button"
                    variant={focusMode ? 'default' : 'ghost'}
                    size="sm"
                    aria-pressed={focusMode}
                    onClick={() => setFocusMode(!focusMode)}
                    data-testid="notes-focus-mode-toggle"
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="file" className="size-3.5" />
                    <span className="max-sm:sr-only">{t('workspace.focusMode')}</span>
                  </Button>
                </div>
                {!search.note ? (
                  <Empty title={t('pick')} />
                ) : open.error ? (
                  <LoadError error={open.error} refetch={open.refetch} isFetching={open.isFetching} />
                ) : (
                  <ListSkeleton />
                )}
              </div>
            </section>
            {emptyInspectorPresence.mounted && (
              <NoteInspectorPaneEmpty
                onClose={handleCloseInspector}
                hiddenBelowLg={!search.note}
                panelRef={emptyInspectorElRef}
                entering={emptyInspectorPresence.entering}
                closing={emptyInspectorPresence.closing}
              />
            )}
          </div>
        )}
      </div>
      )}
      {role !== undefined && (
        <>
          {knowledgeQaOpen && (
            <Suspense fallback={null}>
              <LazyNoteKnowledgeQaPanel
                slug={slug}
                open={knowledgeQaOpen}
                onOpenChange={(nextOpen) => {
                  setKnowledgeQaOpen(nextOpen);
                  if (!nextOpen) setKnowledgeQaInitialQuestion('');
                }}
                initialQuestion={knowledgeQaInitialQuestion}
                notebooks={notebooksList}
                canSaveAsNote={writer}
                onSavedNoteCreated={() => {
                  if (!isSameOrgContext(slug, activePageSlugRef)) return;
                  void refreshNotes();
                }}
                onOpenSavedNote={(noteId) => {
                  if (!isSameOrgContext(slug, activePageSlugRef)) return;
                  go({ list: 'mine', note: noteId });
                }}
                onSelectCitation={(citation) => {
                  go({
                    list: citation.visibility === 'org' ? 'shared' : 'mine',
                    note: citation.noteId,
                  });
                }}
              />
            </Suspense>
          )}
          {wikiAuditOpen && (
            <Suspense fallback={null}>
              <LazyNoteWikiAuditDialog
                slug={slug}
                open={wikiAuditOpen}
                onOpenChange={setWikiAuditOpen}
                canCreateTodo={writer}
                onOpenNote={(noteId) => {
                  go({
                    list: 'shared',
                    note: noteId,
                  });
                }}
              />
            </Suspense>
          )}
        </>
      )}
      {writer && importOpen && (
        <Suspense fallback={null}>
          <LazyNoteImportDialog
            mode="enex"
            open={importOpen}
            onOpenChange={setImportOpen}
            slug={slug}
            notebooks={notebooksList}
            existingNotes={existingPrivateNotesForImport}
            defaultNotebookId={selectedNotebookObj?.id ?? null}
            onImported={(result, meta) => {
              if (!isSameOrgContext(slug, activePageSlugRef)) return;
              void refreshNotes();
              const nextSearch = resolveEnexPostImportSearch(result, meta?.targetNotebookId ?? null);
              if (nextSearch.note) navigateToCreatedNote(nextSearch, nextSearch.note);
              else go(nextSearch);
            }}
          />
        </Suspense>
      )}
      {writer && archiveImportOpen && (
        <Suspense fallback={null}>
          <LazyNoteArchiveImportDialog
            open={archiveImportOpen}
            onOpenChange={setArchiveImportOpen}
            slug={slug}
            notebooks={notebooksList}
            existingNotes={existingPrivateNotesForImport}
            defaultNotebookId={selectedNotebookObj?.id ?? null}
            onImported={(result, meta) => {
              if (!isSameOrgContext(slug, activePageSlugRef)) return;
              void refreshNotes();
              const nextSearch = resolveEnexPostImportSearch(result, meta?.targetNotebookId ?? null);
              if (nextSearch.note) navigateToCreatedNote(nextSearch, nextSearch.note);
              else go(nextSearch);
            }}
          />
        </Suspense>
      )}
      {writer && voiceCaptureOpen && (
        <Suspense fallback={null}>
          <LazyNoteVoiceCaptureDialog
            open={voiceCaptureOpen}
            onOpenChange={setVoiceCaptureOpen}
            slug={slug}
            notebooks={notebooksList}
            defaultNotebookId={selectedNotebookObj?.id ?? null}
            activeNote={
              !isGovernanceView &&
              Boolean(search.note) &&
              open.data &&
              !open.isPlaceholderData &&
              open.data.deletedAt === null &&
              (open.data.mine || (open.data.visibility === 'org' && open.data.editableByOrg === true))
                ? {
                    id: open.data.id,
                    title: open.data.title,
                    revision: open.data.revision,
                    body: open.data.body,
                    editable: true,
                    tainted: open.data.tainted,
                  }
                : null
            }
            beforeAppend={async () => {
              const savers = [...openSavers];
              await Promise.allSettled(savers.map((s) => s.settle()));
              if (savers.some((s) => s.dirty())) {
                throw new Error(t('conflict'));
              }
            }}
            onSaved={(result) => {
              if (!isSameOrgContext(slug, activePageSlugRef)) return;
              if (result.mode === 'create') {
                setCreated(null);
                setFocusBodyNoteId(null);
                navigateToCreatedNote(
                  {
                    list: result.visibility === 'org' ? 'shared' : 'mine',
                    ...(result.notebookId ? { notebook: result.notebookId } : {}),
                    note: result.noteId,
                  },
                  result.noteId,
                );
              }
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
