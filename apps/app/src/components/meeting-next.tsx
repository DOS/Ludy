// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting, proposed from the published minutes (Meetings #6186): the recorder of a meeting whose published action items give a day for a meeting sees the day, a time and a length (this meeting's own,
// editable) and the still-open items as an agenda. "Thêm vào lịch của tôi" adds ONE block to their own Ludy calendar (it blocks their booking slots); Ludy invites nobody and sends nothing, so the agenda is copied
// as text for an invite they send themselves. The day is only ever one an item of the minutes gave, shown here and never typed. When no item gave a day, the card offers up to three free days from the recorder's own
// calendar instead (#7679), each labelled as a suggestion; nothing is saved until the click. The card is absent when nothing qualifies, and needs no AI.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { NEXT_MEETING_STEP, type NextMeetingConfirmed, type NextMeetingStatus } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

// Read fresh each time the card mounts: the days are the minutes' now (an item redacted since is gone).
const FRESH = { staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false } as const;
const LENGTHS = [30, 45, 60, 90, 120] as const;

const pad = (n: number): string => String(n).padStart(2, '0');
const toTime = (minute: number): string => `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
// "HH:MM" from a time input to minutes after midnight, to the step of five minutes (the input's own step is advisory).
function toMinute(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/u.exec(value);
  if (m === null) return null;
  const minute = Math.round((Number(m[1]) * 60 + Number(m[2])) / NEXT_MEETING_STEP) * NEXT_MEETING_STEP;
  return Math.min(minute, 24 * 60 - NEXT_MEETING_STEP);
}

// The agenda as text for an invite the recorder sends themselves: the block's title, the day and time, and the still-open items. Copied, never stored or sent by Ludy.
export function nextMeetingAgendaText(input: { title: string; dayText: string; minute: number; agendaTitle: string; agenda: readonly string[] }): string {
  return [input.title, `${input.dayText} ${toTime(input.minute)}`, '', ...(input.agenda.length > 0 ? [input.agendaTitle, ...input.agenda.map((a) => `- ${a}`)] : [])].join('\n');
}

export function MeetingNextMeeting({ meetingId }: { meetingId: string }) {
  const status = useQuery({ ...orpc.meetings.next.status.queryOptions({ input: { meetingId } }), ...FRESH });
  if (!status.data || (status.data.candidates.length === 0 && status.data.suggestions.length === 0)) return null;
  return <NextMeetingCard meetingId={meetingId} status={status.data} refresh={() => void status.refetch()} />;
}

function NextMeetingCard({ meetingId, status, refresh }: { meetingId: string; status: NextMeetingStatus; refresh: () => void }) {
  const t = useTranslations('meetings.next');
  const locale = useLocale();
  // The days the minutes gave, or (none given) the recorder's own free days as suggestions.
  const suggested = status.candidates.length === 0;
  const options: Array<{ day: string; added: boolean; itemTitle: string | null; startMinute: number | null }> = suggested
    ? status.suggestions.map((s) => ({ day: s.day, added: s.added, itemTitle: null, startMinute: s.startMinute }))
    : status.candidates.map((c) => ({ day: c.day, added: c.added, itemTitle: c.itemTitle, startMinute: null }));
  const [pickedDay, setDay] = useState(options[0]?.day ?? '');
  // The days are read again after a refusal or a click: a day that is no longer offered gives way to the first one, so the select and what is sent never differ.
  const day = options.some((o) => o.day === pickedDay) ? pickedDay : (options[0]?.day ?? '');
  const [time, setTime] = useState(toTime(options[0]?.startMinute ?? status.startMinute));
  const [length, setLength] = useState(status.lengthMinutes);
  const [done, setDone] = useState<NextMeetingConfirmed | null>(null);
  const [copied, setCopied] = useState<'ok' | 'failed' | null>(null);
  const minute = toMinute(time);
  const lengths = LENGTHS.includes(length as (typeof LENGTHS)[number]) ? LENGTHS : ([...LENGTHS, length] as number[]).sort((a, b) => a - b);
  const dayText = (d: string): string => new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  const chosen = options.find((o) => o.day === day);

  const add = useMutation({
    mutationFn: () => orpc.meetings.next.confirm.call({ meetingId, day, startMinute: minute as number, lengthMinutes: length, confirmed: true }),
    onSuccess: async (result: NextMeetingConfirmed) => {
      setDone(result);
      // The block is on the recorder's calendar now: its screens read it again, and the card marks the day.
      await queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
      refresh();
    },
    onError: (error: Error) => {
      // An item redacted or unpublished since the card was shown: the days are read again.
      const code = (error as { code?: string } | null)?.code;
      if (code === 'NEXT_MEETING_DATE_INVALID' || code === 'NEXT_MEETING_SLOT_BUSY') refresh();
    },
  });

  const copy = async () => {
    // A time that is not valid has no text to copy (the button is off then): never a made-up midnight.
    if (minute === null) return;
    try {
      await navigator.clipboard.writeText(nextMeetingAgendaText({ title: status.title, dayText: dayText(day), minute, agendaTitle: t('agendaTitle'), agenda: status.agenda }));
      setCopied('ok');
    } catch {
      setCopied('failed');
    }
  };

  const ids = { day: `next-day-${meetingId}`, time: `next-time-${meetingId}`, length: `next-length-${meetingId}`, why: `next-why-${meetingId}` };
  // Any edit starts a new proposal: the answer of the last click, a copy notice and an error of the last try no longer describe what is on screen.
  const edited = () => {
    setDone(null);
    setCopied(null);
    add.reset();
  };
  const blocked = minute === null || day === '';
  return (
    <section className="space-y-3 rounded-lg border p-3" data-testid="meeting-next" aria-label={t('title')}>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{t('title')}</h3>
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
        <div className="space-y-1">
          <h4 className="text-xs font-medium text-muted-foreground">{t('agendaTitle')}</h4>
          <ul className="list-disc space-y-0.5 pl-5 text-xs" data-testid="next-agenda">
            {status.agenda.map((a, i) => (
              <li key={`${i}-${a}`}>{a}</li>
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
        <Button size="sm" className="max-md:min-h-11" loading={add.isPending} disabled={blocked} aria-describedby={blocked ? ids.why : undefined} onClick={() => add.mutate()} data-testid="next-add">
          {t('add')}
        </Button>
        <Button size="sm" variant="outline" className="max-md:min-h-11" disabled={blocked} aria-describedby={blocked ? ids.why : undefined} onClick={() => void copy()} data-testid="next-copy">
          {t('copy')}
        </Button>
      </div>
      {add.error && <ErrorText>{errorMessage(add.error)}</ErrorText>}
      <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="next-state">
        {done !== null ? (done.alreadyAdded ? t('alreadyAdded') : t('saved')) : chosen?.added ? t('onCalendar') : ''}
        {copied === 'ok' ? ` ${t('copied')}` : copied === 'failed' ? ` ${t('copyFailed')}` : ''}
      </p>
    </section>
  );
}
