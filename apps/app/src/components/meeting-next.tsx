// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting, proposed from the published minutes (Meetings #6186): the recorder of a meeting whose published action items give a day for a meeting sees the day, a time and a length (this meeting's own,
// editable) and the still-open items as an agenda. "Thêm vào lịch của tôi" adds ONE block to their own Ludy calendar (it blocks their booking slots); Ludy invites nobody and sends nothing, so the agenda is copied
// as text for an invite they send themselves. The day is only ever one an item of the minutes gave, shown here and never typed. When no item gave a day, the card offers up to three free days from the recorder's own
// calendar instead (#7679), each labelled as a suggestion; nothing is saved until the click. The card is absent when nothing qualifies, and needs no AI.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { NEXT_MEETING_STEP, type NextMeetingConfirmed, type NextMeetingStatus } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, ListSkeleton, LoadError } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  countSelectedAgendaItems,
  execCopyFallback,
  selectNextMeetingAgendaItems,
} from '../lib/meeting-recap-digest-workbench.ts';
import { copyText } from '../lib/minutes-link.ts';

// Read fresh each time the card mounts: the days are the minutes' now (an item redacted since is gone).
const FRESH = { staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false } as const;
const LENGTHS = [30, 45, 60, 90, 120] as const;

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;

const pad = (n: number): string => String(n).padStart(2, '0');
const toTime = (minute: number): string => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
// "HH:MM" from a time input to minutes after midnight, to the step of five minutes (the input's own step is advisory).
export function toMinute(value: string): number | null {
  const match = /^(\d{2}):(\d{2})$/u.exec(value);
  if (match === null) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  const minute = Math.round((h * 60 + m) / NEXT_MEETING_STEP) * NEXT_MEETING_STEP;
  return Math.min(minute, 24 * 60 - NEXT_MEETING_STEP);
}

// Crash-safe UTC calendar-day formatter: malformed or rolled-over ISO dates return the raw string instead of throwing RangeError.
export function formatNextMeetingDay(d: string, locale: string): string {
  if (!ISO_DAY_RE.test(d)) return d;
  const parsed = new Date(`${d}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== d) return d;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' }).format(parsed);
  } catch {
    return d;
  }
}

// The agenda as text for an invite the recorder sends themselves: the block's title, the day and time, and the still-open items. Copied, never stored or sent by Ludy.
export function nextMeetingAgendaText(input: { title: string; dayText: string; minute: number; agendaTitle: string; agenda: readonly string[] }): string {
  return [input.title, `${input.dayText} ${toTime(input.minute)}`, '', ...(input.agenda.length > 0 ? [input.agendaTitle, ...input.agenda.map((a) => `- ${a}`)] : [])].join('\n');
}

// Plain open-items agenda fallback when no date or calendar slot is available to schedule automatically (#8981).
export function openItemsAgendaText(input: { title: string; agendaTitle: string; agenda: readonly string[] }): string {
  const header = input.title.trim();
  const bullets = input.agenda
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map((item) => `- ${item}`);
  if (header === '' && bullets.length === 0) return '';
  if (header === '') return [input.agendaTitle, ...bullets].join('\n');
  return [header, ...(bullets.length > 0 ? ['', input.agendaTitle, ...bullets] : [])].join('\n');
}

export interface MeetingNextMeetingProps {
  meetingId: string;
  /** Render inside a dialog (shows loading, error, and empty-schedule fallback instead of collapsing to null) (#8981). */
  inDialog?: boolean;
  /** Meeting title fallback when `meetings.next.status` cannot propose a calendar slot (#8981). */
  fallbackTitle?: string;
  /** Open-item titles from the current view as a clipboard fallback when no calendar slot is proposed (#8981). */
  fallbackAgenda?: readonly string[];
}

function uniqueNonEmptyItems(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function NextMeetingOpenItemsFallback({
  meetingId,
  title,
  agenda,
  heading,
  note,
}: {
  meetingId: string;
  title: string;
  agenda: readonly string[];
  heading?: string | undefined;
  note: string;
}) {
  const t = useTranslations('meetings.next');
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const [failedText, setFailedText] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const items = uniqueNonEmptyItems(agenda);
  const itemsKey = `${meetingId}\u0000${items.join('\u0001')}`;
  const [excludedState, setExcludedState] = useState<{ key: string; indices: Set<number> }>(() => ({
    key: itemsKey,
    indices: new Set(),
  }));
  const excludedIndices = excludedState.key === itemsKey ? excludedState.indices : new Set<number>();
  const selectedItems = selectNextMeetingAgendaItems(items, excludedIndices);
  const selectionCounts = countSelectedAgendaItems(items.length, excludedIndices);
  const text =
    selectedItems.length > 0
      ? openItemsAgendaText({ title, agendaTitle: t('agendaTitle'), agenda: selectedItems })
      : '';

  const clearCopyFeedback = () => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(null);
    setFailedText(null);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(null);
    setFailedText(null);
  }, [meetingId, text]);

  useEffect(() => {
    if (copied !== 'failed' || failedText === null) return;
    const el = fallbackTextareaRef.current;
    if (el) {
      el.focus?.();
      el.select?.();
    }
  }, [copied, failedText]);

  const toggleItem = (index: number, checked: boolean) => {
    setExcludedState((prev) => {
      const next = new Set(prev.key === itemsKey ? prev.indices : []);
      if (checked) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return { key: itemsKey, indices: next };
    });
    clearCopyFeedback();
  };

  const toggleAllItems = () => {
    if (selectionCounts.allSelected) {
      const allExcluded = new Set<number>();
      for (let i = 0; i < items.length; i += 1) allExcluded.add(i);
      setExcludedState({ key: itemsKey, indices: allExcluded });
    } else {
      setExcludedState({ key: itemsKey, indices: new Set() });
    }
    clearCopyFeedback();
  };

  const copyOpenItems = async () => {
    if (selectedItems.length === 0 || text === '') return;
    const seq = ++seqRef.current;
    let ok = false;
    try {
      ok = await copyText(text, {
        clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
        execCopy: () => execCopyFallback(text, fallbackTextareaRef.current),
      });
    } catch {
      ok = false;
    }
    if (!mountedRef.current || seqRef.current !== seq) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopied(ok ? 'ok' : 'failed');
    setFailedText(ok ? null : text);
    if (ok) {
      timerRef.current = setTimeout(() => {
        if (!mountedRef.current || seqRef.current !== seq) return;
        setCopied(null);
        timerRef.current = null;
      }, 2500);
    }
  };

  return (
    <section className="space-y-3" data-testid="meeting-next-empty" aria-label={heading ?? t('title')}>
      <div className="space-y-1">
        {heading && <h3 className="text-sm font-semibold text-foreground">{heading}</h3>}
        <p className="text-xs text-muted-foreground">{note}</p>
      </div>
      {items.length > 0 ? (
        <>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className="text-xs font-medium text-muted-foreground">{t('agendaTitle')}</h4>
                <span className="text-xs tabular-nums text-muted-foreground" data-testid="next-fallback-selected-count">
                  {t('selectedCount', {
                    selected: String(selectionCounts.selected),
                    total: String(selectionCounts.total),
                  })}
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-md:min-h-11"
                onClick={toggleAllItems}
                data-testid="next-fallback-toggle-all"
              >
                {selectionCounts.allSelected ? t('clearSelection') : t('selectAll')}
              </Button>
            </div>
            <ul className="space-y-1 text-xs" data-testid="next-fallback-agenda">
              {items.map((item, idx) => (
                <li key={`${idx}-${item}`}>
                  <label className="flex cursor-pointer items-center gap-2 max-md:min-h-11">
                    <Checkbox
                      checked={!excludedIndices.has(idx)}
                      onCheckedChange={(checked) => toggleItem(idx, checked === true)}
                      data-testid={`next-fallback-item-${idx}`}
                    />
                    <span>{item}</span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={selectedItems.length === 0 || text === ''}
              onClick={() => void copyOpenItems()}
              data-testid="next-copy-open-items"
            >
              {copied === 'ok' ? t('copiedLabel') : t('copyOpenItems')}
            </Button>
          </div>
          {copied === 'failed' && failedText !== null && (
            <Textarea
              ref={fallbackTextareaRef}
              readOnly
              aria-label={t('copyFallbackLabel')}
              rows={Math.min(10, Math.max(4, failedText.split('\n').length))}
              value={failedText}
              data-testid="next-fallback-copy-text"
            />
          )}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">{t('agendaNone')}</p>
      )}
      <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="next-fallback-state">
        {copied === 'ok' ? t('copied') : copied === 'failed' ? t('copyFailed') : ''}
      </p>
    </section>
  );
}

export function MeetingNextMeeting({
  meetingId,
  inDialog = false,
  fallbackTitle = '',
  fallbackAgenda = [],
}: MeetingNextMeetingProps) {
  const t = useTranslations('meetings.next');
  const status = useQuery({ ...orpc.meetings.next.status.queryOptions({ input: { meetingId } }), ...FRESH });
  if (!inDialog) {
    if (!status.data || (status.data.candidates.length === 0 && status.data.suggestions.length === 0)) return null;
    return <NextMeetingCard key={meetingId} meetingId={meetingId} status={status.data} refresh={() => void status.refetch()} />;
  }
  if (status.isPending) {
    return (
      <div className="py-2" role="status" aria-live="polite" data-testid="meeting-next-loading">
        <ListSkeleton rows={2} />
      </div>
    );
  }
  const effectiveTitle = status.data?.title || fallbackTitle;
  const effectiveAgenda = status.data && status.data.agenda.length > 0 ? status.data.agenda : fallbackAgenda;
  if (status.isError) {
    return (
      <div className="space-y-3" data-testid="meeting-next-error">
        <LoadError error={status.error} refetch={status.refetch} isFetching={status.isFetching} />
        {effectiveAgenda.length > 0 && (
          <NextMeetingOpenItemsFallback meetingId={meetingId} title={effectiveTitle} agenda={effectiveAgenda} note={t('loadErrorDesc')} />
        )}
      </div>
    );
  }
  if (!status.data || (status.data.candidates.length === 0 && status.data.suggestions.length === 0)) {
    return (
      <NextMeetingOpenItemsFallback
        meetingId={meetingId}
        title={effectiveTitle}
        agenda={effectiveAgenda}
        heading={t('emptyTitle')}
        note={t('emptyDesc')}
      />
    );
  }
  return <NextMeetingCard key={meetingId} meetingId={meetingId} status={status.data} refresh={() => void status.refetch()} inDialog />;
}

type ConfirmNextMeetingVars = {
  epoch: number;
  meetingId: string;
  day: string;
  startMinute: number;
  lengthMinutes: number;
};

export function NextMeetingCard({
  meetingId,
  status,
  refresh,
  inDialog = false,
}: {
  meetingId: string;
  status: NextMeetingStatus;
  refresh: () => void;
  inDialog?: boolean;
}) {
  const t = useTranslations('meetings.next');
  const locale = useLocale();
  const idPrefix = useId();
  // The days the minutes gave, or (none given) the recorder's own free days as suggestions.
  const suggested = status.candidates.length === 0;
  const options: Array<{ day: string; added: boolean; itemTitle: string | null; startMinute: number | null }> = suggested
    ? status.suggestions.map((s) => ({ day: s.day, added: s.added, itemTitle: null, startMinute: s.startMinute }))
    : status.candidates.map((c) => ({ day: c.day, added: c.added, itemTitle: c.itemTitle, startMinute: null }));
  const defaultDay = options[0]?.day ?? '';
  const defaultTime = toTime(options[0]?.startMinute ?? status.startMinute);
  const defaultLength = status.lengthMinutes;
  const [pickedDay, setDay] = useState(defaultDay);
  // The days are read again after a refusal or a click: a day that is no longer offered gives way to the first one, so the select and what is sent never differ.
  const day = options.some((o) => o.day === pickedDay) ? pickedDay : defaultDay;
  const [time, setTime] = useState(defaultTime);
  const [length, setLength] = useState(defaultLength);
  const [done, setDone] = useState<NextMeetingConfirmed | null>(null);
  const [submitError, setSubmitError] = useState<Error | null>(null);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const [failedText, setFailedText] = useState<string | null>(null);
  const agendaKey = `${meetingId}\u0000${status.agenda.join('\u0001')}`;
  const [excludedState, setExcludedState] = useState<{ key: string; indices: Set<number> }>(() => ({
    key: agendaKey,
    indices: new Set(),
  }));
  const excludedIndices = excludedState.key === agendaKey ? excludedState.indices : new Set<number>();
  const selectedAgenda = selectNextMeetingAgendaItems(status.agenda, excludedIndices);
  const selectionCounts = countSelectedAgendaItems(status.agenda.length, excludedIndices);
  const mountedRef = useRef(true);
  const addInFlightRef = useRef(false);
  const addEpochRef = useRef(0);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const prevMeetingIdRef = useRef(meetingId);
  const defaultsRef = useRef({ day: defaultDay, time: defaultTime, length: defaultLength });
  defaultsRef.current = { day: defaultDay, time: defaultTime, length: defaultLength };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const minute = toMinute(time);
  const lengths = LENGTHS.includes(length as (typeof LENGTHS)[number]) ? LENGTHS : ([...LENGTHS, length] as number[]).sort((a, b) => a - b);
  const dayText = (d: string): string => formatNextMeetingDay(d, locale);
  const chosen = options.find((o) => o.day === day);

  const add = useMutation({
    mutationFn: (vars: ConfirmNextMeetingVars) =>
      orpc.meetings.next.confirm.call({
        meetingId: vars.meetingId,
        day: vars.day,
        startMinute: vars.startMinute,
        lengthMinutes: vars.lengthMinutes,
        confirmed: true,
      }),
    onSuccess: async (result: NextMeetingConfirmed, vars: ConfirmNextMeetingVars) => {
      if (mountedRef.current && addEpochRef.current === vars.epoch && meetingIdRef.current === vars.meetingId) {
        setSubmitError(null);
        setDone(result);
      }
      // The block is on the recorder's calendar now: its screens read it again even if this card unmounted or switched meetings mid-flight.
      try {
        await queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() }).catch(() => undefined);
      } catch {
        // Ignore calendar cache invalidation failures; the confirmed block is already saved.
      }
      if (!mountedRef.current || addEpochRef.current !== vars.epoch || meetingIdRef.current !== vars.meetingId) return;
      refreshRef.current();
    },
    onError: (error: Error, vars: ConfirmNextMeetingVars) => {
      if (!mountedRef.current || addEpochRef.current !== vars.epoch || meetingIdRef.current !== vars.meetingId) return;
      setSubmitError(error);
      // An item redacted or unpublished since the card was shown: the days are read again.
      const code = (error as { code?: string } | null)?.code;
      if (code === 'NEXT_MEETING_DATE_INVALID' || code === 'NEXT_MEETING_SLOT_BUSY') refreshRef.current();
    },
    onSettled: (_data, _error, vars) => {
      if (addEpochRef.current === vars.epoch && meetingIdRef.current === vars.meetingId) {
        addInFlightRef.current = false;
      }
    },
  });
  const addResetRef = useRef(add.reset);
  addResetRef.current = add.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      addEpochRef.current += 1;
      addInFlightRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    addEpochRef.current += 1;
    addInFlightRef.current = false;
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setDay(defaultsRef.current.day);
    setTime(defaultsRef.current.time);
    setLength(defaultsRef.current.length);
    setDone(null);
    setSubmitError(null);
    setCopied(null);
    setFailedText(null);
    addResetRef.current();
  }, [meetingId]);

  useEffect(() => {
    if (copied !== 'failed' || failedText === null) return;
    const el = fallbackTextareaRef.current;
    if (el) {
      el.focus?.();
      el.select?.();
    }
  }, [copied, failedText]);

  const clearCopyFeedback = () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(null);
    setFailedText(null);
  };

  const toggleAgendaItem = (index: number, checked: boolean) => {
    setExcludedState((prev) => {
      const next = new Set(prev.key === agendaKey ? prev.indices : []);
      if (checked) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return { key: agendaKey, indices: next };
    });
    clearCopyFeedback();
  };

  const toggleAllAgenda = () => {
    if (selectionCounts.allSelected) {
      const allExcluded = new Set<number>();
      for (let i = 0; i < status.agenda.length; i += 1) allExcluded.add(i);
      setExcludedState({ key: agendaKey, indices: allExcluded });
    } else {
      setExcludedState({ key: agendaKey, indices: new Set() });
    }
    clearCopyFeedback();
  };

  const copy = async () => {
    // A time that is not valid or missing day has no text to copy (the button is off then): never a made-up midnight.
    if (minute === null || day === '' || add.isPending || addInFlightRef.current) return;
    const seq = ++copySeqRef.current;
    const text = nextMeetingAgendaText({
      title: status.title,
      dayText: dayText(day),
      minute,
      agendaTitle: t('agendaTitle'),
      agenda: selectedAgenda,
    });
    let ok = false;
    try {
      ok = await copyText(text, {
        clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
        execCopy: () => execCopyFallback(text, fallbackTextareaRef.current),
      });
    } catch {
      ok = false;
    }
    if (!mountedRef.current || copySeqRef.current !== seq) return;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(ok ? 'ok' : 'failed');
    setFailedText(ok ? null : text);
    if (ok) {
      copyTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || copySeqRef.current !== seq) return;
        setCopied(null);
        copyTimerRef.current = null;
      }, 2500);
    }
  };

  const ids = {
    day: `${idPrefix}-day`,
    time: `${idPrefix}-time`,
    length: `${idPrefix}-length`,
    why: `${idPrefix}-why`,
  };
  // Any edit starts a new proposal: the answer of the last click, a copy notice and an error of the last try no longer describe what is on screen.
  const edited = () => {
    addEpochRef.current += 1;
    addInFlightRef.current = false;
    clearCopyFeedback();
    setDone(null);
    setSubmitError(null);
    add.reset();
  };
  const blocked = minute === null || day === '';
  const submitAdd = () => {
    if (blocked || minute === null || day === '' || addInFlightRef.current || add.isPending) return;
    addInFlightRef.current = true;
    const epoch = ++addEpochRef.current;
    setSubmitError(null);
    try {
      add.mutate({ epoch, meetingId, day, startMinute: minute, lengthMinutes: length });
    } catch {
      if (addEpochRef.current === epoch && meetingIdRef.current === meetingId) {
        addInFlightRef.current = false;
      }
    }
  };
  return (
    <section
      className={inDialog ? 'space-y-3' : 'space-y-3 rounded-lg border p-3'}
      data-testid="meeting-next"
      aria-label={t('title')}
    >
      <div className="space-y-1">
        {!inDialog && <h3 className="text-sm font-semibold">{t('title')}</h3>}
        <p className="text-xs text-muted-foreground">{suggested ? t('descSuggested') : t('desc')}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <label htmlFor={ids.day} className="text-xs font-medium text-muted-foreground">
            {t('day')}
          </label>
          <NativeSelect
            id={ids.day}
            className="w-full max-md:min-h-11"
            value={day}
            disabled={add.isPending}
            onChange={(e) => {
              setDay(e.target.value);
              // A suggested day comes with the start of its own free slot.
              const startMinute = options.find((o) => o.day === e.target.value)?.startMinute ?? null;
              if (startMinute !== null) setTime(toTime(startMinute));
              edited();
            }}
          >
            {options.map((o) => (
              <NativeSelectOption key={o.day} value={o.day}>
                {suggested ? t('suggestedDay', { day: dayText(o.day) }) : dayText(o.day)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.time} className="text-xs font-medium text-muted-foreground">
            {t('time')}
          </label>
          <Input
            id={ids.time}
            type="time"
            step={NEXT_MEETING_STEP * 60}
            className="max-md:min-h-11"
            value={time}
            disabled={add.isPending}
            aria-invalid={minute === null}
            aria-describedby={minute === null ? ids.why : undefined}
            onChange={(e) => {
              setTime(e.target.value);
              edited();
            }}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor={ids.length} className="text-xs font-medium text-muted-foreground">
            {t('length')}
          </label>
          <NativeSelect
            id={ids.length}
            className="w-full max-md:min-h-11"
            value={String(length)}
            disabled={add.isPending}
            onChange={(e) => {
              setLength(Number(e.target.value));
              edited();
            }}
          >
            {lengths.map((n) => (
              <NativeSelectOption key={n} value={String(n)}>
                {t('minutes', { n: String(n) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>
      {chosen && chosen.itemTitle !== null && (
        <p className="text-xs text-muted-foreground" data-testid="next-item">
          {t('fromItem', { item: chosen.itemTitle })}
        </p>
      )}
      {suggested && (
        <p className="text-xs text-muted-foreground" data-testid="next-suggested">
          {t('suggestedNote')}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('calendarTitle', { title: status.title })}</p>
      {status.agenda.length > 0 ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-xs font-medium text-muted-foreground">{t('agendaTitle')}</h4>
              <span className="text-xs tabular-nums text-muted-foreground" data-testid="next-agenda-selected-count">
                {t('selectedCount', {
                  selected: String(selectionCounts.selected),
                  total: String(selectionCounts.total),
                })}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              onClick={toggleAllAgenda}
              data-testid="next-agenda-toggle-all"
            >
              {selectionCounts.allSelected ? t('clearSelection') : t('selectAll')}
            </Button>
          </div>
          <ul className="space-y-1 text-xs" data-testid="next-agenda">
            {status.agenda.map((a, i) => (
              <li key={`${i}-${a}`}>
                <label className="flex cursor-pointer items-center gap-2 max-md:min-h-11">
                  <Checkbox
                    checked={!excludedIndices.has(i)}
                    onCheckedChange={(checked) => toggleAgendaItem(i, checked === true)}
                    data-testid={`next-agenda-item-${i}`}
                  />
                  <span>{a}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t('agendaNone')}</p>
      )}
      <p className="text-xs text-muted-foreground">{t('effect')}</p>
      {blocked && (
        <p id={ids.why} className="text-xs text-muted-foreground">
          {t('needTime')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          loading={add.isPending}
          disabled={blocked || add.isPending}
          aria-describedby={blocked ? ids.why : undefined}
          onClick={submitAdd}
          data-testid="next-add"
        >
          {t('add')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          disabled={blocked || add.isPending}
          aria-describedby={blocked ? ids.why : undefined}
          onClick={() => void copy()}
          data-testid="next-copy"
        >
          {copied === 'ok' ? t('copiedLabel') : t('copy')}
        </Button>
      </div>
      {copied === 'failed' && failedText !== null && (
        <Textarea
          ref={fallbackTextareaRef}
          readOnly
          aria-label={t('copyFallbackLabel')}
          rows={Math.min(10, Math.max(4, failedText.split('\n').length))}
          value={failedText}
          data-testid="next-copy-fallback"
        />
      )}
      {submitError && <ErrorText>{errorMessage(submitError)}</ErrorText>}
      <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="next-state">
        {done !== null ? (done.alreadyAdded ? t('alreadyAdded') : t('saved')) : chosen?.added ? t('onCalendar') : ''}
        {copied === 'ok' ? ` ${t('copied')}` : copied === 'failed' ? ` ${t('copyFailed')}` : ''}
      </p>
    </section>
  );
}
