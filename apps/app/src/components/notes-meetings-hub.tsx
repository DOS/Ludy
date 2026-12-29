// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 2 (#7762, Refs #7760): Action hub rendered inside the Notes "Meetings" bucket.
// Surfaces recent unsaved meetings for 1-click import into Notes and upcoming calendar meetings
// for 1-click private Meeting Prep Note creation (100% deterministic, zero AI calls).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { AgendaEvent, MeetingListItem, NoteSummary, NoteVisibility, NotebookSummary } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isMfaRequired, isModuleOff, isOrgAccessRevoked, isUnauthenticated } from '../lib/errors.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { buildMeetingPrepNoteDraft, findExistingMeetingPrepNote } from '../lib/notes-meeting-bridge.ts';
import { useDefaultMeetingNotebookPref } from '../lib/notes-nav-prefs.ts';
import { toast } from '../lib/toast.ts';
import { meetingsInstalled } from './linked-meetings.tsx';
import type { NoteTranscriptDialogCreatedResult } from './notes/note-transcript-dialog.tsx';

const LazyNoteTranscriptDialog = lazy(() =>
  import('./notes/note-transcript-dialog.tsx').then((m) => ({
    default: m.NoteTranscriptDialog,
  })),
);
import { refreshNotes } from './notes-panel.tsx';
import { retryFocus, retryLoad } from './ui.tsx';

const MAX_HUB_ITEMS = 5;
const MAX_JS_DATE_MS = 8.64e15;
const ISO_DATE_OR_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|[+-](\d{2}):?(\d{2}))?)?$/;

function shouldRetryHubQuery(count: number, error: unknown): boolean {
  return (
    !isModuleOff(error) &&
    !isUnauthenticated(error) &&
    !isMfaRequired(error) &&
    !isOrgAccessRevoked(error) &&
    count < 1
  );
}

function isValidIsoCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  return (
    Number.isFinite(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

/**
 * Sanitizes single-line display labels in NotesMeetingsHub:
 * strips C0/C1 controls, Unicode BiDi overrides/isolates, zero-width/invisible fillers,
 * and lone UTF-16 surrogates, normalizes Vietnamese diacritics to NFC, and collapses whitespace.
 */
export function sanitizeHubDisplayText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\r' || ch === '\n' || ch === '\t' || code === 0x0085 || code === 0x2028 || code === 0x2029) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFiller =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x17b4 ||
      code === 0x17b5 ||
      code === 0x180e ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2064) ||
      code === 0x3164 ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0xe0000 && code <= 0xe007f);
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFiller) {
      out += ch;
    }
  }
  return out
    .replace(/\p{Cf}+/gu, '')
    .normalize('NFC')
    .replace(/\p{White_Space}+/gu, ' ')
    .trim();
}

/** Validates an ISO date or timestamp before formatting and guards against RangeError or "Invalid Date". */
export function formatSafeHubTimestamp(
  value: string | null | undefined,
  formatter: (iso: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = sanitizeHubDisplayText(value);
  if (trimmed === '') return null;
  const match = ISO_DATE_OR_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidIsoCalendarDate(year, month, day)) return null;
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return null;
  }
  if (match[8] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return null;
  try {
    const formatted = sanitizeHubDisplayText(formatter(trimmed));
    if (formatted === '' || /invalid\s+date/i.test(formatted)) return null;
    return formatted;
  } catch {
    return null;
  }
}

interface SaveSummaryVars {
  meeting: MeetingListItem;
  originSlug: string;
  originEpoch: number;
  requestId: number;
}

interface CreatePrepNoteVars {
  event: AgendaEvent;
  originSlug: string;
  originEpoch: number;
  requestId: number;
}

interface TranscriptSession {
  originSlug: string;
  originEpoch: number;
}

interface NotesMeetingsHubProps {
  slug: string;
  writer: boolean;
  inTrash?: boolean | undefined;
  existingNotes: readonly NoteSummary[];
  notebooks?: readonly NotebookSummary[] | undefined;
  defaultNotebookId?: string | null | undefined;
  onOpenNote: (noteId: string, opts?: { visibility?: NoteVisibility; notebookId?: string | null }) => void;
  creationDisabled?: boolean | undefined;
  onCreatingChange?: ((creating: boolean, originSlug?: string) => void) | undefined;
  onTranscriptNoteCreated?: ((result: NoteTranscriptDialogCreatedResult) => void) | undefined;
}

export function NotesMeetingsHub({
  slug,
  writer,
  inTrash = false,
  existingNotes,
  notebooks = [],
  defaultNotebookId = null,
  onOpenNote,
  creationDisabled = false,
  onCreatingChange,
  onTranscriptNoteCreated,
}: NotesMeetingsHubProps) {
  const t = useTranslations('notes.meetingsHub');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const f = useFormat();
  const selectId = useId();
  const normalizedSlug = typeof slug === 'string' ? slug.trim() : '';
  const liveOrg = readLiveOrgSlug();
  const orgMatches = normalizedSlug !== '' && (liveOrg === undefined || liveOrg === normalizedSlug);
  const resolvedLocale: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const meetingsOn = meetingsInstalled();

  const [prevSlug, setPrevSlug] = useState(normalizedSlug);
  const [savingMeetingId, setSavingMeetingId] = useState<string | null>(null);
  const [creatingEventId, setCreatingEventId] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [prepError, setPrepError] = useState<unknown>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [transcriptSession, setTranscriptSession] = useState<TranscriptSession | null>(null);
  const [storedDefaultNotebookId, setStoredDefaultNotebookId] = useDefaultMeetingNotebookPref(normalizedSlug);

  if (prevSlug !== normalizedSlug) {
    setPrevSlug(normalizedSlug);
    setSavingMeetingId(null);
    setCreatingEventId(null);
    setSaveError(null);
    setPrepError(null);
    setTranscriptOpen(false);
    setTranscriptSession(null);
  }

  const mountedRef = useRef(true);
  const activeSlugRef = useRef(normalizedSlug);
  const lastSlugRef = useRef(normalizedSlug);
  const onCreatingChangeRef = useRef(onCreatingChange);
  onCreatingChangeRef.current = onCreatingChange;
  const wasHubCreatingRef = useRef<string | null>(null);
  const saveLockRef = useRef(false);
  const saveRequestIdRef = useRef(0);
  const prepLockRef = useRef(false);
  const prepRequestIdRef = useRef(0);
  const pendingRetryRef = useRef<'meetings' | 'agenda' | null>(null);
  const meetingsRetryRef = useRef<HTMLButtonElement>(null);
  const agendaRetryRef = useRef<HTMLButtonElement>(null);

  const compatibleNotebooks = useMemo(
    () => notebooks.filter((nb) => nb.visibility === 'org' || nb.mine),
    [notebooks],
  );
  const resolvedDefaultNotebookId = useMemo(() => {
    const candidate = storedDefaultNotebookId ?? defaultNotebookId ?? null;
    return candidate && compatibleNotebooks.some((nb) => nb.id === candidate) ? candidate : null;
  }, [storedDefaultNotebookId, defaultNotebookId, compatibleNotebooks]);

  const meetingsQuery = useQuery({
    ...orpc.meetings.list.queryOptions({ input: { limit: 30 } }),
    enabled: writer && !inTrash && meetingsOn && orgMatches,
    staleTime: 60_000,
    retry: shouldRetryHubQuery,
  });

  const agendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: writer && !inTrash && meetingsOn && orgMatches,
    staleTime: 60_000,
    retry: shouldRetryHubQuery,
  });

  const meetingsModuleOff = isModuleOff(meetingsQuery.error);
  const agendaModuleOff = isModuleOff(agendaQuery.error);
  const meetingsLoadError = orgMatches && meetingsQuery.error && !meetingsModuleOff ? meetingsQuery.error : null;
  const agendaLoadError = orgMatches && agendaQuery.error && !agendaModuleOff ? agendaQuery.error : null;

  const savedMeetingIds = useMemo(() => {
    const ids = new Set<string>();
    for (const note of existingNotes) {
      if (note.deletedAt === null && note.sourceMeetingId) {
        ids.add(note.sourceMeetingId);
      }
    }
    return ids;
  }, [existingNotes]);

  const unsavedMeetings = useMemo<MeetingListItem[]>(() => {
    if (!orgMatches || !Array.isArray(meetingsQuery.data) || meetingsModuleOff) return [];
    return meetingsQuery.data
      .filter(
        (m) =>
          (m.status === 'completed' || (m.status === 'ready' && m.hasTranscript)) &&
          !savedMeetingIds.has(m.id),
      )
      .slice(0, MAX_HUB_ITEMS);
  }, [orgMatches, meetingsQuery.data, meetingsModuleOff, savedMeetingIds]);

  const upcomingEvents = useMemo<AgendaEvent[]>(() => {
    if (!orgMatches || !Array.isArray(agendaQuery.data?.events) || agendaModuleOff) return [];
    return agendaQuery.data.events.slice(0, MAX_HUB_ITEMS);
  }, [orgMatches, agendaQuery.data, agendaModuleOff]);

  const isCurrentOrgEpoch = (originSlug: string, originEpoch: number): boolean =>
    isSameOrgContext(originSlug, activeSlugRef) && getCacheEpoch(queryClient) === originEpoch;

  const saveSummary = useMutation({
    networkMode: 'always',
    mutationFn: async ({ meeting, originSlug, originEpoch, requestId }: SaveSummaryVars) => {
      const visibility: NoteVisibility = meeting.visibility === 'org' ? 'org' : 'private';
      const selectedNb = resolvedDefaultNotebookId
        ? compatibleNotebooks.find((nb) => nb.id === resolvedDefaultNotebookId)
        : undefined;
      const canPlaceInNotebook = selectedNb
        ? visibility === 'org'
          ? selectedNb.visibility === 'org'
          : true
        : false;
      const targetNotebookId = canPlaceInNotebook && selectedNb ? selectedNb.id : null;
      const orgApi = clientForOrg(originSlug);
      const written = await orgApi.notes.fromMeetingSummary({
        meetingId: meeting.id,
        includeHeldAt: true,
        ...(targetNotebookId ? { notebookId: targetNotebookId } : {}),
      });
      return {
        written,
        originSlug,
        originEpoch,
        requestId,
        visibility,
        targetNotebookId,
        skippedPrivateNb: Boolean(selectedNb && !canPlaceInNotebook),
      };
    },
    onSuccess: ({ written, originSlug, originEpoch, requestId, visibility, targetNotebookId, skippedPrivateNb }) => {
      if (
        !mountedRef.current ||
        !isCurrentOrgEpoch(originSlug, originEpoch) ||
        saveRequestIdRef.current !== requestId
      ) {
        return;
      }
      setSaveError(null);
      void refreshNotes();
      toast(
        skippedPrivateNb ? t('defaultNotebookPrivateIgnored') : t('savedSummaryToast'),
        'success',
      );
      onOpenNote(written.noteId, { visibility, notebookId: targetNotebookId });
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        !isCurrentOrgEpoch(vars.originSlug, vars.originEpoch) ||
        saveRequestIdRef.current !== vars.requestId
      ) {
        return;
      }
      setSaveError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (saveRequestIdRef.current === vars.requestId) {
        saveLockRef.current = false;
      }
      if (
        mountedRef.current &&
        isSameOrgContext(vars.originSlug, activeSlugRef) &&
        saveRequestIdRef.current === vars.requestId
      ) {
        setSavingMeetingId(null);
      }
    },
  });

  const createPrepNote = useMutation({
    networkMode: 'always',
    mutationFn: async ({ event, originSlug, originEpoch, requestId }: CreatePrepNoteVars) => {
      const cleanEventTitle = sanitizeHubDisplayText(event.title);
      const existing =
        findExistingMeetingPrepNote(existingNotes, cleanEventTitle) ??
        (cleanEventTitle !== event.title ? findExistingMeetingPrepNote(existingNotes, event.title) : null);
      if (existing) {
        return {
          noteId: existing.id,
          created: false,
          originSlug,
          originEpoch,
          requestId,
          notebookId: existing.notebookId ?? null,
        };
      }
      const draft = buildMeetingPrepNoteDraft(
        { title: cleanEventTitle, startAt: event.startsAt },
        resolvedLocale,
      );
      const orgApi = clientForOrg(originSlug);
      const written = await orgApi.notes.create({
        title: draft.title,
        body: draft.body,
        tags: [resolvedLocale === 'en' ? 'meeting' : 'hop'],
        visibility: 'private',
        ...(resolvedDefaultNotebookId ? { notebookId: resolvedDefaultNotebookId } : {}),
      });
      return {
        noteId: written.noteId,
        created: true,
        originSlug,
        originEpoch,
        requestId,
        notebookId: resolvedDefaultNotebookId,
      };
    },
    onSuccess: (result) => {
      if (
        !mountedRef.current ||
        !isCurrentOrgEpoch(result.originSlug, result.originEpoch) ||
        prepRequestIdRef.current !== result.requestId
      ) {
        return;
      }
      setPrepError(null);
      if (result.created) {
        void refreshNotes();
        toast(t('prepCreatedToast'), 'success');
      }
      onOpenNote(result.noteId, { visibility: 'private', notebookId: result.notebookId });
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        !isCurrentOrgEpoch(vars.originSlug, vars.originEpoch) ||
        prepRequestIdRef.current !== vars.requestId
      ) {
        return;
      }
      setPrepError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (prepRequestIdRef.current === vars.requestId) {
        prepLockRef.current = false;
      }
      if (
        mountedRef.current &&
        isSameOrgContext(vars.originSlug, activeSlugRef) &&
        prepRequestIdRef.current === vars.requestId
      ) {
        setCreatingEventId(null);
      }
    },
  });

  const saveResetRef = useRef(saveSummary.reset);
  useEffect(() => {
    saveResetRef.current = saveSummary.reset;
  }, [saveSummary.reset]);

  const prepResetRef = useRef(createPrepNote.reset);
  useEffect(() => {
    prepResetRef.current = createPrepNote.reset;
  }, [createPrepNote.reset]);

  const isHubCreating = savingMeetingId !== null || creatingEventId !== null;

  useEffect(() => {
    const nextSlug = isHubCreating ? normalizedSlug : null;
    if (wasHubCreatingRef.current !== nextSlug) {
      const prevSlug = wasHubCreatingRef.current;
      wasHubCreatingRef.current = nextSlug;
      if (prevSlug) onCreatingChangeRef.current?.(false, prevSlug);
      if (nextSlug) onCreatingChangeRef.current?.(true, nextSlug);
    }
  }, [isHubCreating, normalizedSlug]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      saveRequestIdRef.current += 1;
      saveLockRef.current = false;
      prepRequestIdRef.current += 1;
      prepLockRef.current = false;
      if (wasHubCreatingRef.current) {
        const prevSlug = wasHubCreatingRef.current;
        wasHubCreatingRef.current = null;
        onCreatingChangeRef.current?.(false, prevSlug);
      }
    };
  }, []);

  useEffect(() => {
    activeSlugRef.current = normalizedSlug;
    if (lastSlugRef.current === normalizedSlug) return;
    lastSlugRef.current = normalizedSlug;
    saveRequestIdRef.current += 1;
    saveLockRef.current = false;
    prepRequestIdRef.current += 1;
    prepLockRef.current = false;
    pendingRetryRef.current = null;
    saveResetRef.current();
    prepResetRef.current();
  }, [normalizedSlug]);

  useEffect(() => {
    if (!retryFocus.pending) return;
    if (pendingRetryRef.current === 'meetings' && !meetingsQuery.isFetching && meetingsLoadError) {
      retryFocus.pending = false;
      pendingRetryRef.current = null;
      meetingsRetryRef.current?.focus();
    } else if (pendingRetryRef.current === 'agenda' && !agendaQuery.isFetching && agendaLoadError) {
      retryFocus.pending = false;
      pendingRetryRef.current = null;
      agendaRetryRef.current?.focus();
    }
  }, [meetingsQuery.isFetching, meetingsLoadError, agendaQuery.isFetching, agendaLoadError]);

  if (!writer || inTrash || normalizedSlug === '') return null;
  const meetingsStripsVisible =
    meetingsOn && !(meetingsModuleOff && agendaModuleOff);

  const isSavingAny = savingMeetingId !== null;
  const isCreatingAny = creatingEventId !== null;

  const handleSaveSummary = (meeting: MeetingListItem) => {
    if (creationDisabled || !orgMatches || !isSameOrgContext(normalizedSlug, activeSlugRef) || saveLockRef.current || isSavingAny) {
      return;
    }
    saveLockRef.current = true;
    const requestId = ++saveRequestIdRef.current;
    const originSlug = normalizedSlug;
    const originEpoch = getCacheEpoch(queryClient);
    setSaveError(null);
    setSavingMeetingId(meeting.id);
    if (wasHubCreatingRef.current !== originSlug) {
      if (wasHubCreatingRef.current) onCreatingChangeRef.current?.(false, wasHubCreatingRef.current);
      wasHubCreatingRef.current = originSlug;
      onCreatingChangeRef.current?.(true, originSlug);
    }
    try {
      saveSummary.mutate({ meeting, originSlug, originEpoch, requestId });
    } catch (err) {
      if (saveRequestIdRef.current === requestId) {
        saveLockRef.current = false;
      }
      if (!saveLockRef.current && !prepLockRef.current && wasHubCreatingRef.current) {
        const prevSlug = wasHubCreatingRef.current;
        wasHubCreatingRef.current = null;
        onCreatingChangeRef.current?.(false, prevSlug);
      }
      if (
        mountedRef.current &&
        isCurrentOrgEpoch(originSlug, originEpoch) &&
        saveRequestIdRef.current === requestId
      ) {
        setSavingMeetingId(null);
        setSaveError(err);
      }
    }
  };

  const handleCreatePrepNote = (event: AgendaEvent) => {
    if (creationDisabled || !orgMatches || !isSameOrgContext(normalizedSlug, activeSlugRef) || prepLockRef.current || isCreatingAny) {
      return;
    }
    prepLockRef.current = true;
    const requestId = ++prepRequestIdRef.current;
    const originSlug = normalizedSlug;
    const originEpoch = getCacheEpoch(queryClient);
    setPrepError(null);
    setCreatingEventId(event.id);
    if (wasHubCreatingRef.current !== originSlug) {
      if (wasHubCreatingRef.current) onCreatingChangeRef.current?.(false, wasHubCreatingRef.current);
      wasHubCreatingRef.current = originSlug;
      onCreatingChangeRef.current?.(true, originSlug);
    }
    try {
      createPrepNote.mutate({ event, originSlug, originEpoch, requestId });
    } catch (err) {
      if (prepRequestIdRef.current === requestId) {
        prepLockRef.current = false;
      }
      if (!saveLockRef.current && !prepLockRef.current && wasHubCreatingRef.current) {
        const prevSlug = wasHubCreatingRef.current;
        wasHubCreatingRef.current = null;
        onCreatingChangeRef.current?.(false, prevSlug);
      }
      if (
        mountedRef.current &&
        isCurrentOrgEpoch(originSlug, originEpoch) &&
        prepRequestIdRef.current === requestId
      ) {
        setCreatingEventId(null);
        setPrepError(err);
      }
    }
  };

  const handleOpenTranscript = () => {
    if (!orgMatches || !isSameOrgContext(normalizedSlug, activeSlugRef)) return;
    setTranscriptSession({ originSlug: normalizedSlug, originEpoch: getCacheEpoch(queryClient) });
    setTranscriptOpen(true);
  };

  return (
    <section
      data-testid="notes-meetings-hub"
      aria-label={t('label')}
      className="mt-3 space-y-3 rounded-lg border border-border bg-muted/40 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-foreground">{t('title')}</h2>
        {meetingsStripsVisible && (
          <Link
            to="/$slug/meetings"
            params={{ slug: normalizedSlug }}
            className="inline-flex items-center text-xs text-link underline max-md:min-h-11"
            data-testid="notes-meetings-hub-open-meetings"
          >
            {t('openMeetings')}
          </Link>
        )}
      </div>

      {/* Transcript drop trigger (always available for writers, even with meetings module off) */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2.5 text-xs"
        data-testid="notes-meetings-hub-transcript-drop"
      >
        <div className="min-w-0 flex-1 space-y-0.5">
          <h3 className="text-xs font-medium text-foreground">{t('transcriptHeading')}</h3>
          <p className="text-xs text-subtle-foreground">{t('transcriptDescription')}</p>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={handleOpenTranscript}
          className="shrink-0 gap-1.5 max-md:min-h-11"
          data-testid="notes-hub-transcript-import-btn"
        >
          <ProjectIcon name="upload" className="size-3.5" />
          <span>{t('transcriptImportBtn')}</span>
        </Button>
      </div>

      {compatibleNotebooks.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <Label htmlFor={selectId} className="text-xs font-medium text-muted-foreground">
            {t('defaultNotebookLabel')}
          </Label>
          <NativeSelect
            id={selectId}
            value={resolvedDefaultNotebookId ?? ''}
            onChange={(e) => {
              if (!orgMatches) return;
              setStoredDefaultNotebookId(e.target.value || null);
            }}
            className="w-full sm:w-56 max-md:min-h-11"
            data-testid="notes-hub-default-notebook-select"
          >
            <NativeSelectOption value="">{t('defaultNotebookUnfiled')}</NativeSelectOption>
            {compatibleNotebooks.map((nb) => {
              const safeStack = sanitizeHubDisplayText(nb.stackName);
              const safeName = sanitizeHubDisplayText(nb.name);
              const optionLabel = safeStack && safeName ? `${safeStack} / ${safeName}` : safeName || safeStack;
              return (
                <NativeSelectOption key={nb.id} value={nb.id}>
                  {optionLabel}
                </NativeSelectOption>
              );
            })}
          </NativeSelect>
        </div>
      )}

      {meetingsStripsVisible && (
        <>
          {/* Strip 1: Unsaved summarized meetings */}
          <div className="space-y-1.5 border-t border-border pt-2.5" data-testid="notes-meetings-hub-unsaved">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{t('unsavedHeading')}</h3>
              {!meetingsLoadError && unsavedMeetings.length > 0 && (
                <Badge variant="outline" className="text-xs tabular-nums">
                  {unsavedMeetings.length}
                </Badge>
              )}
            </div>
            {meetingsLoadError ? (
              <div className="space-y-2" data-testid="notes-meetings-hub-unsaved-error">
                <Alert variant="destructive" role="alert" className="border-destructive/30 bg-destructive/10">
                  {errorMessage(meetingsLoadError)}
                </Alert>
                <Button
                  ref={meetingsRetryRef}
                  type="button"
                  size="xs"
                  variant="outline"
                  loading={meetingsQuery.isFetching}
                  disabled={meetingsQuery.isFetching}
                  onClick={() => {
                    pendingRetryRef.current = 'meetings';
                    void retryLoad(() => meetingsQuery.refetch());
                  }}
                  className="max-md:min-h-11"
                  data-testid="notes-meetings-hub-unsaved-retry"
                >
                  {tCommon('retry')}
                </Button>
              </div>
            ) : unsavedMeetings.length === 0 ? (
              <p className="text-xs text-subtle-foreground" data-testid="notes-meetings-hub-unsaved-empty">
                {t('unsavedEmpty')}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {unsavedMeetings.map((meeting) => {
                  const isSaving = savingMeetingId === meeting.id;
                  const safeTitle = sanitizeHubDisplayText(meeting.title);
                  const dateLabel =
                    formatSafeHubTimestamp(meeting.startedAt, f.date) ??
                    formatSafeHubTimestamp(meeting.createdAt, f.date);
                  return (
                    <li
                      key={meeting.id}
                      data-testid={`notes-hub-meeting-${meeting.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <Link
                          to="/$slug/meetings/$id"
                          params={{ slug: normalizedSlug, id: meeting.id }}
                          className="inline-flex max-w-full items-center font-medium text-foreground hover:text-link hover:underline max-md:min-h-11"
                        >
                          <span className="truncate">{safeTitle}</span>
                        </Link>
                        {dateLabel !== null && (
                          <span className="block text-xs text-subtle-foreground tabular-nums">
                            {dateLabel}
                          </span>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        loading={isSaving}
                        disabled={creationDisabled || isSavingAny}
                        onClick={() => handleSaveSummary(meeting)}
                        data-testid={`notes-hub-save-meeting-${meeting.id}`}
                        className="shrink-0 max-md:min-h-11"
                      >
                        {t('saveToNotes')}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Strip 2: Upcoming calendar meetings -> 1-click prep note */}
          <div className="space-y-1.5 border-t border-border pt-2.5" data-testid="notes-meetings-hub-upcoming">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{t('upcomingHeading')}</h3>
              {!agendaLoadError && upcomingEvents.length > 0 && (
                <Badge variant="outline" className="text-xs tabular-nums">
                  {upcomingEvents.length}
                </Badge>
              )}
            </div>
            {agendaLoadError ? (
              <div className="space-y-2" data-testid="notes-meetings-hub-upcoming-error">
                <Alert variant="destructive" role="alert" className="border-destructive/30 bg-destructive/10">
                  {errorMessage(agendaLoadError)}
                </Alert>
                <Button
                  ref={agendaRetryRef}
                  type="button"
                  size="xs"
                  variant="outline"
                  loading={agendaQuery.isFetching}
                  disabled={agendaQuery.isFetching}
                  onClick={() => {
                    pendingRetryRef.current = 'agenda';
                    void retryLoad(() => agendaQuery.refetch());
                  }}
                  className="max-md:min-h-11"
                  data-testid="notes-meetings-hub-upcoming-retry"
                >
                  {tCommon('retry')}
                </Button>
              </div>
            ) : upcomingEvents.length === 0 ? (
              <p className="text-xs text-subtle-foreground" data-testid="notes-meetings-hub-upcoming-empty">
                {t('upcomingEmpty')}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {upcomingEvents.map((ev) => {
                  const safeTitle = sanitizeHubDisplayText(ev.title);
                  const dateTimeLabel = formatSafeHubTimestamp(ev.startsAt, f.dateTime);
                  const existing =
                    findExistingMeetingPrepNote(existingNotes, safeTitle) ??
                    (safeTitle !== ev.title ? findExistingMeetingPrepNote(existingNotes, ev.title) : null);
                  const isCreating = creatingEventId === ev.id;
                  return (
                    <li
                      key={ev.id}
                      data-testid={`notes-hub-upcoming-${ev.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-foreground">{safeTitle}</p>
                        {dateTimeLabel !== null && (
                          <span className="text-xs text-subtle-foreground tabular-nums">
                            {dateTimeLabel}
                          </span>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant={existing ? 'secondary' : 'outline'}
                        loading={isCreating}
                        disabled={creationDisabled || isCreatingAny}
                        onClick={() => handleCreatePrepNote(ev)}
                        data-testid={`notes-hub-prep-event-${ev.id}`}
                        className="shrink-0 gap-1 max-md:min-h-11"
                      >
                        <ProjectIcon name="file" className="size-3" />
                        {existing ? t('openPrepNote') : t('createPrepNote')}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </>
      )}

      {saveError !== null && (
        <Alert
          variant="destructive"
          role="alert"
          className="border-destructive/30 bg-destructive/10"
          data-testid="notes-meetings-hub-save-error"
        >
          {errorMessage(saveError)}
        </Alert>
      )}
      {prepError !== null && (
        <Alert
          variant="destructive"
          role="alert"
          className="border-destructive/30 bg-destructive/10"
          data-testid="notes-meetings-hub-prep-error"
        >
          {errorMessage(prepError)}
        </Alert>
      )}

      {transcriptOpen && transcriptSession && (
        <Suspense fallback={null}>
          <LazyNoteTranscriptDialog
            key={normalizedSlug}
            open={transcriptOpen}
            onOpenChange={(nextOpen) => {
              setTranscriptOpen(nextOpen);
              if (!nextOpen) {
                setTranscriptSession(null);
              }
            }}
            slug={normalizedSlug}
            notebooks={notebooks}
            defaultNotebookId={resolvedDefaultNotebookId}
            onOpenNote={(noteId, opts) => {
              if (!mountedRef.current || !isCurrentOrgEpoch(transcriptSession.originSlug, transcriptSession.originEpoch)) {
                return;
              }
              onOpenNote(noteId, opts);
            }}
            onCreated={(res) => {
              if (!mountedRef.current || !isCurrentOrgEpoch(transcriptSession.originSlug, transcriptSession.originEpoch)) {
                return;
              }
              if (onTranscriptNoteCreated) {
                onTranscriptNoteCreated(res);
              } else {
                onOpenNote(res.noteId, { visibility: res.visibility, notebookId: res.notebookId });
              }
            }}
          />
        </Suspense>
      )}
    </section>
  );
}
