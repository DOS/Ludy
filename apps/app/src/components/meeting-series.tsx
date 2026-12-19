// SPDX-License-Identifier: AGPL-3.0-only
// A series of meetings on a meeting's page (#3542, owner decision 2026-11-17): "Việc còn dở từ buổi trước", the items of the previous meeting of the series that are still open (accepted ones
// with the live status of their task, ones nobody accepted as "chưa giao"), and, for the recorder, a click that carries an item into their own notes and a control that says this meeting
// follows an earlier one they recorded. Only what the caller may read arrives: a reader who did not read the previous meeting gets no block and no hint that there is one. No AI is used.
// The workbench (#9743): "Quá hạn" on an item whose day has passed in Vietnam, "Tất cả / Của tôi / Quá hạn" pills, a copy of the visible checklist, the recorder's "carry all" in one save,
// and a search of the earlier-meetings picker. No extra read on load: the pills and the copy work on the items already read.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { SERIES_ITEMS_MAX, vietnamToday, vnDateOf, type SeriesOpenItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { appendNoteLine, noteLineFor } from '../lib/series-notes.ts';
import {
  SERIES_TRIAGE_FILTERS,
  appendNoteLines,
  formatSeriesChecklist,
  isSeriesItemOverdue,
  matchesSeriesTriage,
  searchEarlierMeetings,
  seriesChecklistLines,
  seriesTriageCounts,
  type SeriesTriageFilter,
} from '../lib/meeting-series-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';
import { isImeComposing } from '../lib/ime.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { memberLabel } from './meeting-results.tsx';
import { useMe } from './conversation-inbox.tsx';
import { ErrorText } from './ui.tsx';

// Reading the items is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const PHONE_BUTTON = 'max-md:min-h-11';

const refreshSeries = (meetingId: string) => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.series.openItems.queryKey({ input: { meetingId } }) });
};

const refreshNotes = (meetingId: string) => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.queryKey({ input: { meetingId } }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.queryKey({ input: { meetingId } }) });
};

const refreshNotesOnly = (meetingId: string) => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.queryKey({ input: { meetingId } }) });
};

function isNotesStaleError(error: unknown): boolean {
  const e = error as { code?: unknown; data?: { code?: unknown } | null } | null;
  if (e?.code === 'NOTES_STALE' || e?.data?.code === 'NOTES_STALE') return true;
  return error instanceof Error && error.message === 'NOTES_STALE';
}

function parseEpochMs(iso: string | null): number | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function MeetingSeries({ meetingId, isRecorder, startedAt, today }: { meetingId: string; isRecorder: boolean; startedAt: string | null; today?: string }) {
  const open = useQuery({ ...orpc.meetings.series.openItems.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const { members, userId } = useMe();
  const data = open.data;
  if (!data) return null;
  const whoOf = (item: SeriesOpenItem) => (item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : (item.assigneeSeat ?? item.who));
  // Keyed by the meeting: its pills, copy feedback and search start afresh on another meeting.
  return (
    <div className="space-y-3" data-testid="meeting-series">
      {data.previous && (
        <OpenItemsCard
          key={`open-${meetingId}`}
          meetingId={meetingId}
          previous={data.previous}
          items={data.items}
          cut={data.cut === true}
          isRecorder={isRecorder}
          userId={userId}
          today={today ?? vietnamToday()}
          whoOf={whoOf}
        />
      )}
      {isRecorder && <Follow key={`follow-${meetingId}`} meetingId={meetingId} inSeries={data.inSeries} startedAt={startedAt} userId={userId} />}
    </div>
  );
}

function OpenItemsCard({
  meetingId,
  previous,
  items,
  cut,
  isRecorder,
  userId,
  today,
  whoOf,
}: {
  meetingId: string;
  previous: { title: string; startedAt: string };
  items: SeriesOpenItem[];
  cut: boolean;
  isRecorder: boolean;
  userId: string | null;
  today: string;
  whoOf: (item: SeriesOpenItem) => string;
}) {
  const t = useTranslations('meetings.series');
  const [filter, setFilter] = useState<SeriesTriageFilter>('all');
  const [notesBusy, setNotesBusy] = useState(false);
  const notesBusyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const beginNoteCarry = (): boolean => {
    if (notesBusyRef.current) return false;
    notesBusyRef.current = true;
    if (mountedRef.current) setNotesBusy(true);
    return true;
  };
  const endNoteCarry = () => {
    notesBusyRef.current = false;
    if (mountedRef.current) setNotesBusy(false);
  };
  const copy = useCopyFeedback();
  const counts = seriesTriageCounts(items, userId, today);
  const visible = items.filter((item) => matchesSeriesTriage(item, filter, userId, today));
  const checklist = formatSeriesChecklist(visible, whoOf);
  return (
    <Card data-testid="series-open-items">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('from', { title: previous.title, date: vnDateOf(previous.startedAt) })}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {items.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <div role="group" aria-label={t('triageLabel')} className="flex flex-wrap gap-1.5" data-testid="series-triage">
              {SERIES_TRIAGE_FILTERS.map((key) => (
                <Button
                  key={key}
                  type="button"
                  size="sm"
                  className={PHONE_BUTTON}
                  variant={filter === key ? 'default' : 'outline'}
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                  data-testid={`series-triage-${key}`}
                >
                  {t(`triage.${key}`, { count: String(counts[key]) })}
                </Button>
              ))}
            </div>
            <Button type="button" size="sm" variant="outline" className={PHONE_BUTTON} disabled={checklist === ''} onClick={() => copy.run(checklist)} data-testid="series-copy">
              {t('copyOpen')}
            </Button>
            {/* Keyed by the filter: its result speaks of the items it carried, not of another filter's. */}
            {isRecorder && (
              <CarryAll
                key={filter}
                meetingId={meetingId}
                items={visible}
                whoOf={whoOf}
                notesBusy={notesBusy}
                beginNoteCarry={beginNoteCarry}
                endNoteCarry={endNoteCarry}
              />
            )}
            <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="series-copy-status">
              {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : null}
            </span>
          </div>
        )}
        {items.length > 0 && visible.length === 0 && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="series-triage-empty">
            <span>{t('triageEmpty')}</span>
            <Button type="button" size="sm" variant="ghost" className={PHONE_BUTTON} onClick={() => setFilter('all')}>
              {t('triageReset')}
            </Button>
          </div>
        )}
        {visible.length > 0 && (
          <ul className="space-y-2">
            {visible.map((item) => (
              <OpenItem
                key={item.id}
                item={item}
                meetingId={meetingId}
                isRecorder={isRecorder}
                overdue={isSeriesItemOverdue(item, today)}
                who={whoOf(item)}
                notesBusy={notesBusy}
                beginNoteCarry={beginNoteCarry}
                endNoteCarry={endNoteCarry}
              />
            ))}
          </ul>
        )}
        {cut && (
          <p className="text-xs text-muted-foreground" data-testid="series-cut">
            {t('cut', { count: String(SERIES_ITEMS_MAX) })}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// The recorder carries every visible item into their own notes at once: one read of the notes, one save stamped with that read, so an edit in between is refused as stale and not lost (#5881).
function CarryAll({
  meetingId,
  items,
  whoOf,
  notesBusy,
  beginNoteCarry,
  endNoteCarry,
}: {
  meetingId: string;
  items: SeriesOpenItem[];
  whoOf: (item: SeriesOpenItem) => string;
  notesBusy: boolean;
  beginNoteCarry: () => boolean;
  endNoteCarry: () => void;
}) {
  const t = useTranslations('meetings.series');
  const lines = seriesChecklistLines(items, whoOf);
  const carry = useMutation({
    mutationFn: async (toAdd: string[]): Promise<{ kind: 'full' } | { kind: 'done'; added: number }> => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId });
      const next = appendNoteLines(notes.body, toAdd);
      if (next.kind === 'full') return { kind: 'full' };
      if (next.added === 0) return { kind: 'done', added: 0 };
      await orpc.meetings.results.notesSave.call({ meetingId, body: next.body, basedOn: notes.updatedAt });
      return { kind: 'done', added: next.added };
    },
    onSuccess: (result) => {
      if (result.kind === 'done' && result.added > 0) refreshNotes(meetingId);
    },
    onError: (error) => {
      if (isNotesStaleError(error)) refreshNotesOnly(meetingId);
    },
    onSettled: () => {
      endNoteCarry();
    },
  });
  const handleCarryAll = () => {
    if (lines.length === 0 || notesBusy || carry.isPending) return;
    if (!beginNoteCarry()) return;
    carry.reset();
    carry.mutate(lines);
  };
  const result = carry.data;
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={PHONE_BUTTON}
        disabled={lines.length === 0 || notesBusy}
        loading={carry.isPending}
        onClick={handleCarryAll}
        data-testid="series-carry-all"
      >
        {t('carryAll')}
      </Button>
      <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="series-carry-all-status">
        {result?.kind === 'done' ? (result.added === 0 ? t('carryAllNone') : t('carryAllDone', { count: result.added })) : null}
      </span>
      {result?.kind === 'full' && <ErrorText>{t('carryAllFull')}</ErrorText>}
      {carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </>
  );
}

function OpenItem({
  item,
  meetingId,
  isRecorder,
  overdue,
  who,
  notesBusy,
  beginNoteCarry,
  endNoteCarry,
}: {
  item: SeriesOpenItem;
  meetingId: string;
  isRecorder: boolean;
  overdue: boolean;
  who: string;
  notesBusy: boolean;
  beginNoteCarry: () => boolean;
  endNoteCarry: () => void;
}) {
  const t = useTranslations('meetings.series');
  const mountedRef = useRef(true);
  const rafRef = useRef<number | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);
  const carry = useMutation({
    // The recorder's own notes are read and saved by the existing commands: the line goes at the end of what they have, once, and nothing is cut.
    mutationFn: async (): Promise<{ kind: 'full' } | { kind: 'done' }> => {
      const notes = await orpc.meetings.results.notesGet.call({ meetingId });
      const next = appendNoteLine(notes.body, noteLineFor(item.title, who));
      if (next === null) return { kind: 'full' };
      // The stamp of the notes it just read: a put into them (or an editor save) between this read and the save is refused as stale, and the click is made again on the new notes, not lost (#5881).
      await orpc.meetings.results.notesSave.call({ meetingId, body: next, basedOn: notes.updatedAt });
      return { kind: 'done' };
    },
    onSuccess: (result) => {
      if (result.kind !== 'done') return;
      refreshNotes(meetingId);
      if (!mountedRef.current) return;
      // The button that held the focus is gone: the focus goes to its result.
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (!mountedRef.current) return;
        document.getElementById(`series-carried-${item.id}`)?.focus();
      });
    },
    onError: (error) => {
      if (isNotesStaleError(error)) refreshNotesOnly(meetingId);
    },
    onSettled: () => {
      endNoteCarry();
    },
  });
  const carried = carry.data?.kind === 'done';
  const full = carry.data?.kind === 'full';
  const handleCarry = () => {
    if (carried || notesBusy || carry.isPending) return;
    if (!beginNoteCarry()) return;
    carry.reset();
    carry.mutate();
  };
  return (
    <li className="flex flex-wrap items-center gap-2 text-sm" data-testid="series-item" data-assigned={item.assigned}>
      <span id={`series-item-${item.id}`} className="font-medium">{item.title}</span>
      {who !== '' && <span className="text-muted-foreground">{who}</span>}
      {item.taskHidden === true ? (
        <span className="text-xs text-muted-foreground" data-testid="series-task-hidden">{t('taskHidden')}</span>
      ) : item.assigned ? (
        item.taskStatus && <Badge variant="outline">{t(`status.${item.taskStatus}`)}</Badge>
      ) : (
        <Badge variant="secondary">{t('unassigned')}</Badge>
      )}
      {item.due && <span className="text-xs text-muted-foreground">{t('due', { date: vnDateOf(item.due) })}</span>}
      {overdue && (
        <Badge variant="destructive" data-testid="series-overdue">
          {t('overdue')}
        </Badge>
      )}
      {/* The button is replaced by its result, so the result is a live region that was already there (the button's name gets the item's title as its description). */}
      {isRecorder && (
        <>
          {!carried && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_BUTTON}
              aria-describedby={`series-item-${item.id}`}
              disabled={notesBusy}
              loading={carry.isPending}
              onClick={handleCarry}
            >
              {t('carry')}
            </Button>
          )}
          <span id={`series-carried-${item.id}`} tabIndex={-1} role="status" className="text-xs text-muted-foreground">
            {carried ? t('carried') : null}
          </span>
        </>
      )}
      {full && <ErrorText>{t('notesFull')}</ErrorText>}
      {carry.error && <ErrorText>{errorMessage(carry.error)}</ErrorText>}
    </li>
  );
}

// The recorder says this meeting follows an earlier one they recorded (or leaves its series). The earlier meetings offered are the ones they recorded that started before this one.
function Follow({ meetingId, inSeries, startedAt, userId }: { meetingId: string; inSeries: boolean; startedAt: string | null; userId: string | null }) {
  const t = useTranslations('meetings.series');
  const list = useQuery({ ...orpc.meetings.list.queryOptions({ input: { limit: 100 } }), enabled: !inSeries, ...READ_ONCE });
  const [pick, setPick] = useState('');
  const [query, setQuery] = useState('');
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const composingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const set = useMutation({
    mutationFn: (previousMeetingId: string | null) => orpc.meetings.series.set.call({ meetingId, previousMeetingId }),
    onSuccess: () => {
      if (mountedRef.current) {
        setPick('');
        setQuery('');
      }
      refreshSeries(meetingId);
    },
    onSettled: () => {
      inFlightRef.current = false;
    },
  });
  const submitSeries = (previousMeetingId: string | null) => {
    if (inFlightRef.current || set.isPending) return;
    inFlightRef.current = true;
    set.reset();
    set.mutate(previousMeetingId);
  };
  const currentStartedAtMs = parseEpochMs(startedAt);
  const earlier = (list.data ?? []).filter((m) => {
    if (m.id === meetingId || m.recorderUserId !== userId || m.startedAt === null) return false;
    const candidateMs = parseEpochMs(m.startedAt);
    if (candidateMs === null) return false;
    if (startedAt === null) return true;
    return currentStartedAtMs !== null && candidateMs < currentStartedAtMs;
  });
  if (inSeries) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="series-leave">
        <span>{t('inSeries')}</span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_BUTTON}
          disabled={set.isPending}
          loading={set.isPending}
          onClick={() => submitSeries(null)}
        >
          {t('leave')}
        </Button>
        {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
      </div>
    );
  }
  if (earlier.length === 0) return null;
  // The picked meeting stays offered while the search hides the others, so the select never holds a value it does not list.
  const found = searchEarlierMeetings(earlier, query);
  const shown = pick !== '' && !found.some((m) => m.id === pick) ? [...earlier.filter((m) => m.id === pick), ...found] : found;
  return (
    <div className="space-y-1" data-testid="series-follow">
      <p className="text-sm font-medium">{t('follow')}</p>
      <p className="text-xs text-muted-foreground">{t('followHint')}</p>
      <div className="flex flex-wrap items-center gap-2">
        {earlier.length > 1 && (
          <Input
            type="search"
            className="max-w-xs max-md:min-h-11"
            aria-label={t('followSearch')}
            placeholder={t('followSearch')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              composingRef.current = false;
            }}
            onKeyDown={(e) => {
              const isComposing = composingRef.current || isImeComposing(e);
              if (e.key === 'Escape' && !isComposing && query !== '') {
                e.preventDefault();
                setQuery('');
              }
            }}
            data-testid="series-follow-search"
          />
        )}
        <NativeSelect aria-label={t('follow')} value={pick} disabled={set.isPending} onChange={(e) => setPick(e.target.value)}>
          <NativeSelectOption value="">{t('followPlaceholder')}</NativeSelectOption>
          {shown.map((m) => (
            <NativeSelectOption key={m.id} value={m.id}>
              {`${m.title} (${m.startedAt !== null ? vnDateOf(m.startedAt) : ''})`}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <Button
          type="button"
          size="sm"
          className={PHONE_BUTTON}
          disabled={pick === '' || set.isPending}
          loading={set.isPending}
          onClick={() => {
            if (pick === '') return;
            submitSeries(pick);
          }}
        >
          {t('followApply')}
        </Button>
      </div>
      {query.trim() !== '' && found.length === 0 && (
        <p role="status" className="text-xs text-muted-foreground" data-testid="series-follow-none">
          {t('followSearchNone')}
        </p>
      )}
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
    </div>
  );
}
