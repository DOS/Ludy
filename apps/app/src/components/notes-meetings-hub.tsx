// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 2 (#7762, Refs #7760): Action hub rendered inside the Notes "Meetings" bucket.
// Surfaces recent unsaved meetings for 1-click import into Notes and upcoming calendar meetings
// for 1-click private Meeting Prep Note creation (100% deterministic, zero AI calls).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { AgendaEvent, MeetingListItem, NoteSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import { buildMeetingPrepNoteDraft, findExistingMeetingPrepNote } from '../lib/notes-meeting-bridge.ts';
import { toast } from '../lib/toast.ts';
import { refreshNotes } from './notes-panel.tsx';
import { ErrorText } from './ui.tsx';

const MAX_HUB_ITEMS = 5;

interface NotesMeetingsHubProps {
  slug: string;
  writer: boolean;
  existingNotes: readonly NoteSummary[];
  onOpenNote: (noteId: string) => void;
}

export function NotesMeetingsHub({
  slug,
  writer,
  existingNotes,
  onOpenNote,
}: NotesMeetingsHubProps) {
  const t = useTranslations('notes.meetingsHub');
  const locale = useLocale();
  const f = useFormat();
  const api = clientForOrg(slug);
  const resolvedLocale: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const [savingMeetingId, setSavingMeetingId] = useState<string | null>(null);
  const [creatingEventId, setCreatingEventId] = useState<string | null>(null);

  const meetingsQuery = useQuery({
    ...orpc.meetings.list.queryOptions({ input: { limit: 30 } }),
    enabled: writer,
    staleTime: 60_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });

  const agendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: writer,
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
    mutationFn: async (meetingId: string) => {
      setSavingMeetingId(meetingId);
      return api.notes.fromMeetingSummary({ meetingId, includeHeldAt: true });
    },
    onSuccess: (written) => {
      void refreshNotes();
      toast(t('savedSummaryToast'), 'success');
      onOpenNote(written.noteId);
    },
    onSettled: () => {
      setSavingMeetingId(null);
    },
  });

  const createPrepNote = useMutation({
    mutationFn: async (event: AgendaEvent) => {
      setCreatingEventId(event.id);
      const existing = findExistingMeetingPrepNote(existingNotes, event.title);
      if (existing) {
        return { noteId: existing.id, created: false };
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
      });
      return { noteId: written.noteId, created: true };
    },
    onSuccess: (result) => {
      if (result.created) {
        void refreshNotes();
        toast(t('prepCreatedToast'), 'success');
      }
      onOpenNote(result.noteId);
    },
    onSettled: () => {
      setCreatingEventId(null);
    },
  });

  if (!writer) return null;
  if (isModuleOff(meetingsQuery.error) && isModuleOff(agendaQuery.error)) return null;

  return (
    <section
      data-testid="notes-meetings-hub"
      aria-label={t('label')}
      className="mt-3 space-y-3 rounded-lg border border-border bg-muted/40 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-foreground">{t('title')}</h2>
        <Link
          to="/o/$slug/meetings"
          params={{ slug }}
          className="inline-flex items-center text-xs text-link underline max-md:min-h-11"
          data-testid="notes-meetings-hub-open-meetings"
        >
          {t('openMeetings')}
        </Link>
      </div>

      {/* Strip 1: Unsaved summarized meetings */}
      <div className="space-y-1.5" data-testid="notes-meetings-hub-unsaved">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">{t('unsavedHeading')}</h3>
          {unsavedMeetings.length > 0 && (
            <Badge variant="outline" className="text-[11px] tabular-nums">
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
                      to="/o/$slug/meetings/$id"
                      params={{ slug, id: meeting.id }}
                      className="block truncate font-medium text-foreground hover:text-link hover:underline"
                    >
                      {meeting.title}
                    </Link>
                    <span className="text-[11px] text-subtle-foreground tabular-nums">
                      {f.date(meeting.startedAt ?? meeting.createdAt)}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    loading={isSaving}
                    disabled={saveSummary.isPending}
                    onClick={() => saveSummary.mutate(meeting.id)}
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
            <Badge variant="outline" className="text-[11px] tabular-nums">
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
                    <span className="text-[11px] text-subtle-foreground tabular-nums">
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

      {saveSummary.error && <ErrorText>{errorMessage(saveSummary.error)}</ErrorText>}
      {createPrepNote.error && <ErrorText>{errorMessage(createPrepNote.error)}</ErrorText>}
    </section>
  );
}
