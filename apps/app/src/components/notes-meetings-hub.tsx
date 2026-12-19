// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 2 (#7762, Refs #7760): Action hub rendered inside the Notes "Meetings" bucket.
// Surfaces recent unsaved meetings for 1-click import into Notes and upcoming calendar meetings
// for 1-click private Meeting Prep Note creation (100% deterministic, zero AI calls).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Suspense, lazy, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { AgendaEvent, MeetingListItem, NoteSummary, NoteVisibility, NotebookSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isModuleOff } from '../lib/errors.ts';
import { isSameOrgContext } from '../lib/notes-cache-guard.ts';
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
import { ErrorText } from './ui.tsx';

const MAX_HUB_ITEMS = 5;

interface NotesMeetingsHubProps {
  slug: string;
  writer: boolean;
  inTrash?: boolean | undefined;
  existingNotes: readonly NoteSummary[];
  notebooks?: readonly NotebookSummary[] | undefined;
  defaultNotebookId?: string | null | undefined;
  onOpenNote: (noteId: string, opts?: { visibility?: NoteVisibility; notebookId?: string | null }) => void;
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
  onTranscriptNoteCreated,
}: NotesMeetingsHubProps) {
  const t = useTranslations('notes.meetingsHub');
  const locale = useLocale();
  const f = useFormat();
  const selectId = useId();
  const api = clientForOrg(slug);
  const resolvedLocale: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const meetingsOn = meetingsInstalled();
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;

  const [savingMeetingId, setSavingMeetingId] = useState<string | null>(null);
  const [creatingEventId, setCreatingEventId] = useState<string | null>(null);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [storedDefaultNotebookId, setStoredDefaultNotebookId] = useDefaultMeetingNotebookPref(slug);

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
    enabled: writer && !inTrash && meetingsOn,
    staleTime: 60_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const agendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: writer && !inTrash && meetingsOn,
    staleTime: 60_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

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
    if (!meetingsQuery.data || isModuleOff(meetingsQuery.error)) return [];
    return meetingsQuery.data
      .filter(
        (m) =>
          (m.status === 'completed' || (m.status === 'ready' && m.hasTranscript)) &&
          !savedMeetingIds.has(m.id),
      )
      .slice(0, MAX_HUB_ITEMS);
  }, [meetingsQuery.data, meetingsQuery.error, savedMeetingIds]);

  const upcomingEvents = useMemo<AgendaEvent[]>(() => {
    if (!agendaQuery.data || isModuleOff(agendaQuery.error)) return [];
    return agendaQuery.data.events.slice(0, MAX_HUB_ITEMS);
  }, [agendaQuery.data, agendaQuery.error]);

  const saveSummary = useMutation({
    mutationFn: async (meeting: MeetingListItem) => {
      const originSlug = slug;
      const originEpoch = getCacheEpoch(queryClient);
      setSavingMeetingId(meeting.id);
      const selectedNb = resolvedDefaultNotebookId
        ? compatibleNotebooks.find((nb) => nb.id === resolvedDefaultNotebookId)
        : undefined;
      const canPlaceInNotebook = selectedNb
        ? meeting.visibility === 'org'
          ? selectedNb.visibility === 'org'
          : true
        : false;
      const targetNotebookId = canPlaceInNotebook && selectedNb ? selectedNb.id : null;
      const written = await api.notes.fromMeetingSummary({
        meetingId: meeting.id,
        includeHeldAt: true,
        ...(targetNotebookId ? { notebookId: targetNotebookId } : {}),
      });
      return {
        written,
        originSlug,
        originEpoch,
        visibility: meeting.visibility as NoteVisibility,
        targetNotebookId,
        skippedPrivateNb: Boolean(selectedNb && !canPlaceInNotebook),
      };
    },
    onSuccess: ({ written, originSlug, originEpoch, visibility, targetNotebookId, skippedPrivateNb }) => {
      if (!isSameOrgContext(originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== originEpoch) {
        return;
      }
      void refreshNotes();
      toast(
        skippedPrivateNb ? t('defaultNotebookPrivateIgnored') : t('savedSummaryToast'),
        'success',
      );
      onOpenNote(written.noteId, { visibility, notebookId: targetNotebookId });
    },
    onSettled: () => {
      setSavingMeetingId(null);
    },
  });

  const createPrepNote = useMutation({
    mutationFn: async (event: AgendaEvent) => {
      const originSlug = slug;
      const originEpoch = getCacheEpoch(queryClient);
      setCreatingEventId(event.id);
      const existing = findExistingMeetingPrepNote(existingNotes, event.title);
      if (existing) {
        return {
          noteId: existing.id,
          created: false,
          originSlug,
          originEpoch,
          notebookId: existing.notebookId ?? null,
        };
      }
      const draft = buildMeetingPrepNoteDraft(
        { title: event.title, startAt: event.startsAt },
        resolvedLocale,
      );
      const written = await api.notes.create({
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
        notebookId: resolvedDefaultNotebookId,
      };
    },
    onSuccess: (result) => {
      if (
        !isSameOrgContext(result.originSlug, activeSlugRef) ||
        getCacheEpoch(queryClient) !== result.originEpoch
      ) {
        return;
      }
      if (result.created) {
        void refreshNotes();
        toast(t('prepCreatedToast'), 'success');
      }
      onOpenNote(result.noteId, { visibility: 'private', notebookId: result.notebookId });
    },
    onSettled: () => {
      setCreatingEventId(null);
    },
  });

  if (!writer || inTrash) return null;
  const meetingsStripsVisible =
    meetingsOn && !(isModuleOff(meetingsQuery.error) && isModuleOff(agendaQuery.error));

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
            params={{ slug }}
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
          onClick={() => setTranscriptOpen(true)}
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
            onChange={(e) => setStoredDefaultNotebookId(e.target.value || null)}
            className="w-full sm:w-56 max-md:min-h-11"
            data-testid="notes-hub-default-notebook-select"
          >
            <NativeSelectOption value="">{t('defaultNotebookUnfiled')}</NativeSelectOption>
            {compatibleNotebooks.map((nb) => (
              <NativeSelectOption key={nb.id} value={nb.id}>
                {nb.stackName ? `${nb.stackName} / ${nb.name}` : nb.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      {meetingsStripsVisible && (
        <>
          {/* Strip 1: Unsaved summarized meetings */}
          <div className="space-y-1.5 border-t border-border pt-2.5" data-testid="notes-meetings-hub-unsaved">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{t('unsavedHeading')}</h3>
              {unsavedMeetings.length > 0 && (
                <Badge variant="outline" className="text-xs tabular-nums">
                  {unsavedMeetings.length}
                </Badge>
              )}
            </div>
            {unsavedMeetings.length === 0 ? (
              <p className="text-xs text-subtle-foreground" data-testid="notes-meetings-hub-unsaved-empty">
                {t('unsavedEmpty')}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {unsavedMeetings.map((meeting) => {
                  const isSaving = saveSummary.isPending && savingMeetingId === meeting.id;
                  return (
                    <li
                      key={meeting.id}
                      data-testid={`notes-hub-meeting-${meeting.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <Link
                          to="/$slug/meetings/$id"
                          params={{ slug, id: meeting.id }}
                          className="block truncate font-medium text-foreground hover:text-link hover:underline"
                        >
                          {meeting.title}
                        </Link>
                        <span className="text-xs text-subtle-foreground tabular-nums">
                          {f.date(meeting.startedAt ?? meeting.createdAt)}
                        </span>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        loading={isSaving}
                        disabled={saveSummary.isPending}
                        onClick={() => saveSummary.mutate(meeting)}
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
              {upcomingEvents.length > 0 && (
                <Badge variant="outline" className="text-xs tabular-nums">
                  {upcomingEvents.length}
                </Badge>
              )}
            </div>
            {upcomingEvents.length === 0 ? (
              <p className="text-xs text-subtle-foreground" data-testid="notes-meetings-hub-upcoming-empty">
                {t('upcomingEmpty')}
              </p>
            ) : (
              <ul className="space-y-1.5">
                {upcomingEvents.map((ev) => {
                  const existing = findExistingMeetingPrepNote(existingNotes, ev.title);
                  const isCreating = createPrepNote.isPending && creatingEventId === ev.id;
                  return (
                    <li
                      key={ev.id}
                      data-testid={`notes-hub-upcoming-${ev.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-medium text-foreground">{ev.title}</p>
                        <span className="text-xs text-subtle-foreground tabular-nums">
                          {f.dateTime(ev.startsAt)}
                        </span>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant={existing ? 'secondary' : 'outline'}
                        loading={isCreating}
                        disabled={createPrepNote.isPending}
                        onClick={() => createPrepNote.mutate(ev)}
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

      {saveSummary.error && <ErrorText>{errorMessage(saveSummary.error)}</ErrorText>}
      {createPrepNote.error && <ErrorText>{errorMessage(createPrepNote.error)}</ErrorText>}

      {transcriptOpen && (
        <Suspense fallback={null}>
          <LazyNoteTranscriptDialog
            open={transcriptOpen}
            onOpenChange={setTranscriptOpen}
            slug={slug}
            notebooks={notebooks}
            defaultNotebookId={resolvedDefaultNotebookId}
            onOpenNote={onOpenNote}
            onCreated={(res) => {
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
