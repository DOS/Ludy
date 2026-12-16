// Saved sets of channels (#774): owners and admins name a group of channels on the Channels page, and the composer picks
// a set's channels in one click (still editable after). A channel disconnected later drops out of its sets. A set may
// carry a shared posting queue (#9256): one time zone and weekly slots that its channels without slots of their own
// follow, with Uy's best-time suggestion read across all of them.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { SOCIAL_QUEUE_SLOTS_MAX } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TimeInput } from './time-input.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { minuteLabel, parseMinute, providerName, zoneLabel } from '../lib/social.ts';
import { BEST_TIME_DAYS, BEST_TIME_MIN_POSTS, groupQueueSuggestions, knownZone } from '../lib/social-best-time.ts';
import { QUEUE_ZONES, WEEKDAYS, dayKeyOf, queueRoom, slotsToAdd } from '../lib/social-queue-slots.ts';

type Channel = { id: string; provider: string; displayName: string };

export function ChannelSetsCard({ channels, canEdit }: { channels: readonly Channel[]; canEdit: boolean }) {
  const t = useTranslations('social.channelSets');
  const sets = useQuery(orpc.social.channelSets.list.queryOptions({ input: {} }));
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.social.channelSets.list.key() });
  const save = useMutation({
    mutationFn: () => client.social.channelSets.save({ name: name.trim(), connectionIds: picked }),
    onSuccess: () => {
      setName('');
      setPicked([]);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (setId: string) => client.social.channelSets.remove({ setId }),
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: orpc.social.queues.key() });
    },
  });
  const names = new Map(channels.map((c) => [c.id, `${providerName(c.provider)} · ${c.displayName}`]));
  const list = sets.data ?? [];
  if (!canEdit && list.length === 0) return null;
  return (
    <Card className="block space-y-3 p-4">
      <p className="text-sm font-medium text-foreground">{t('title')}</p>
      <p className="text-xs text-subtle-foreground">{t('hint')}</p>
      {list.length > 0 && (
        <ul className="space-y-2 text-sm">
          {list.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2">
              <span>
                <span className="font-medium text-foreground">{s.name}</span>
                <span className="text-xs text-muted-foreground"> · {s.connectionIds.map((id) => names.get(id) ?? '').filter(Boolean).join(', ') || t('empty')}</span>
              </span>
              {canEdit && (
                <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={remove.isPending} onClick={() => remove.mutate(s.id)}>
                  {t('remove')}
                </Button>
              )}
              <SharedQueue set={s} canEdit={canEdit} />
            </li>
          ))}
        </ul>
      )}
      {canEdit && channels.length > 0 && (
        <form
          className="space-y-2 border-t pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim() && picked.length > 0) save.mutate();
          }}
        >
          <Label htmlFor="channel-set-name" className="text-xs">
            {t('name')}
          </Label>
          <Input id="channel-set-name" value={name} maxLength={80} placeholder={t('namePlaceholder')} onChange={(e) => setName(e.target.value)} />
          <div className="flex flex-wrap gap-3">
            {channels.map((c) => (
              <label key={c.id} className="flex items-center gap-2 text-sm text-muted-foreground">
                <Checkbox
                  checked={picked.includes(c.id)}
                  // A set holds at most 20 channels, as the server allows.
                  disabled={!picked.includes(c.id) && picked.length >= 20}
                  onCheckedChange={(on) => setPicked(on === true ? [...picked, c.id] : picked.filter((id) => id !== c.id))} />
                {names.get(c.id)}
              </label>
            ))}
          </div>
          <Button type="submit" variant="outline" size="sm" disabled={!name.trim() || picked.length === 0 || save.isPending}>
            {t('save')}
          </Button>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        </form>
      )}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </Card>
  );
}

type SetRow = Awaited<ReturnType<typeof orpc.social.channelSets.list.call>>[number];
type At = { weekday: number; minute: number };

// A set's shared posting queue (#9256), folded under the set: the time zone and weekly slots its channels follow, how
// many follow it, and for owners and admins the editor (the same add, every-day and best-time helpers as a channel's).
function SharedQueue({ set, canEdit }: { set: SetRow; canEdit: boolean }) {
  const t = useTranslations('social.channelSets');
  const ts = useTranslations('social');
  const locale = useLocale();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ timeZone: string; slots: At[] } | null>(null);
  const [weekday, setWeekday] = useState(1);
  const [time, setTime] = useState('09:00');
  const [done, setDone] = useState<{ following: number; own: number } | null>(null);
  const saved = set.queue ?? null;
  const current = draft ?? { timeZone: saved?.timeZone ?? 'Asia/Ho_Chi_Minh', slots: saved?.slots ?? [] };
  const write = useMutation({
    mutationFn: (queue: { timeZone: string; slots: At[] } | null) => client.social.channelSets.setQueue({ setId: set.id, queue }),
    onSuccess: (out, sent) => {
      // A change made while the save was on its way stays in the draft.
      setDraft((d) => (sent === null || d === sent ? null : d));
      setDone({ following: out.following.length, own: out.own.length });
      // The members' own queues changed too.
      void queryClient.invalidateQueries({ queryKey: orpc.social.key() });
    },
  });
  const following = set.following?.length ?? 0;
  if (!canEdit && !saved) return null;
  const sorted = [...current.slots].sort((a, b) => a.weekday - b.weekday || a.minute - b.minute);
  const full = queueRoom(current.slots.length) === 0;
  const addAll = (extra: At[]) => {
    const fresh = slotsToAdd(current.slots, extra);
    if (fresh.length > 0) setDraft({ ...current, slots: [...current.slots, ...fresh] });
  };
  const minute = parseMinute(time);
  return (
    <div className="w-full">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-queue`}
        className="inline-flex min-h-11 items-center gap-1.5 rounded text-xs text-muted-foreground hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8"
        onClick={() => setOpen(!open)}
      >
        <span aria-hidden>{open ? '▾' : '▸'}</span>
        {t('queue')}
        <span className="text-subtle-foreground">
          · {saved ? t('queueFollowing', { following, total: set.connectionIds.length, slots: saved.slots.length }) : t('queueNone')}
        </span>
      </button>
      {open && (
        <div id={`${id}-queue`} className="mt-1 space-y-2 rounded-lg border p-3">
          <p className="text-xs text-subtle-foreground">{t('queueHint')}</p>
          <div className="space-y-1 sm:max-w-xs">
            <Label className="text-xs" htmlFor={`${id}-tz`}>
              {ts('timeZone')}
            </Label>
            <NativeSelect id={`${id}-tz`} size="sm" className="w-full max-md:min-h-11" value={current.timeZone} disabled={!canEdit} onChange={(e) => setDraft({ ...current, timeZone: e.target.value })}>
              {[...new Set([current.timeZone, ...QUEUE_ZONES])].map((z) => (
                <NativeSelectOption key={z} value={z}>
                  {zoneLabel(z, locale)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          {sorted.length === 0 ? (
            <p className="text-xs text-subtle-foreground">{ts('noSlots')}</p>
          ) : (
            <ul className="flex flex-wrap gap-1.5" aria-label={t('queue')}>
              {sorted.map((s) => (
                <li key={`${s.weekday}:${s.minute}`} className="inline-flex items-center gap-1.5 rounded-lg border bg-background px-2 py-1 text-xs text-foreground">
                  {ts(`weekday.${dayKeyOf(s.weekday)}`)} <span className="font-mono tabular-nums">{minuteLabel(s.minute)}</span>
                  {canEdit && (
                    <button
                      type="button"
                      aria-label={`${ts('removeSlot')}: ${ts(`weekday.${dayKeyOf(s.weekday)}`)} ${minuteLabel(s.minute)}`}
                      className="inline-flex min-h-6 min-w-6 items-center justify-center rounded text-subtle-foreground hover:text-destructive focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11"
                      onClick={() => setDraft({ ...current, slots: current.slots.filter((x) => !(x.weekday === s.weekday && x.minute === s.minute)) })}
                    >
                      ×
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canEdit && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect size="sm" className="max-md:min-h-11" value={String(weekday)} onChange={(e) => setWeekday(Number(e.target.value))} aria-label={ts('weekdayLabel')}>
                  {WEEKDAYS.map((d) => (
                    <NativeSelectOption key={d} value={String(d)}>
                      {ts(`weekday.${dayKeyOf(d)}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <TimeInput value={time} onChange={setTime} className="w-28" inputClassName="h-7 max-md:min-h-11" aria-label={ts('timeLabel')} />
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={full || minute === null} onClick={() => minute !== null && addAll([{ weekday, minute }])}>
                  {ts('addSlot')}
                </Button>
                <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={full || minute === null} onClick={() => minute !== null && addAll(WEEKDAYS.map((d) => ({ weekday: d, minute })))}>
                  {ts('addEveryDay')}
                </Button>
                <GroupSuggestButton connectionIds={set.connectionIds} timeZone={current.timeZone} slots={current.slots} full={full} onSuggest={addAll} />
                <Button size="sm" className="max-md:min-h-11" disabled={!draft || draft.slots.length === 0 || write.isPending} onClick={() => draft && draft.slots.length > 0 && write.mutate(draft)}>
                  {t('queueSave')}
                </Button>
                {saved && (
                  <Button variant="ghost" size="sm" className="max-md:min-h-11" aria-describedby={`${id}-clear`} disabled={write.isPending} onClick={() => write.mutate(null)}>
                    {t('queueClear')}
                  </Button>
                )}
              </div>
              {saved && (
                <p id={`${id}-clear`} className="text-xs text-subtle-foreground">
                  {t('queueClearHint')}
                </p>
              )}
              {full && <p className="text-xs text-warning">{ts('queueFull', { max: String(SOCIAL_QUEUE_SLOTS_MAX) })}</p>}
            </>
          )}
          {done && !draft && (
            <p role="status" className="text-xs text-muted-foreground">
              {t('queueSaved', { following: done.following, own: done.own })}
            </p>
          )}
          {write.error && <ErrorText>{errorMessage(write.error)}</ErrorText>}
        </div>
      )}
    </div>
  );
}

// The marketing coworker's best-time suggestion for the whole group (#9256): the members' published posts counted together.
function GroupSuggestButton({ connectionIds, timeZone, slots, full, onSuggest }: { connectionIds: readonly string[]; timeZone: string; slots: readonly At[]; full: boolean; onSuggest: (slots: At[]) => void }) {
  const t = useTranslations('social.channelSets');
  const tq = useTranslations('social.queueTools');
  const id = useId();
  const names = useCoworkerNames();
  const history = useQuery({ ...orpc.social.metrics.summary.queryOptions({ input: { days: BEST_TIME_DAYS } }), staleTime: 10 * 60_000 });
  const zone = knownZone(timeZone);
  const found = history.data ? groupQueueSuggestions(history.data, connectionIds, zone, slots) : null;
  const reason = history.error
    ? tq('suggestError')
    : found?.state === 'few'
      ? t('queueSuggestFew', { min: String(BEST_TIME_MIN_POSTS), posts: String(found.posts) })
      : found?.state === 'none'
        ? tq('suggestNone')
        : found?.state === 'had'
          ? tq('suggestHad')
          : null;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-md:min-h-11"
        disabled={full || found?.state !== 'ready'}
        aria-describedby={reason ? `${id}-why` : `${id}-how`}
        onClick={() => found?.state === 'ready' && onSuggest(found.slots.map((x) => ({ weekday: x.weekday, minute: x.minute })))}
      >
        {tq('suggest')}
      </Button>
      <span id={reason ? `${id}-why` : `${id}-how`} className="text-xs text-subtle-foreground">
        {reason ?? t('queueSuggestHint', { days: String(BEST_TIME_DAYS), zone, name: names.marketing })}
      </span>
    </>
  );
}

// Whether a channel's queue follows a channel set's shared queue (#9256) or keeps its own slots, and the one-click
// switch to a set's shared queue. Editing the slots or the time zone below turns a follow into the channel's own slots.
export function QueueFollow({ connectionId, followsSet, canEdit, unsaved }: { connectionId: string; followsSet: { id: string; name: string } | null; canEdit: boolean; unsaved: boolean }) {
  const t = useTranslations('social');
  const sets = useQuery(orpc.social.channelSets.list.queryOptions({ input: {} }));
  const follow = useMutation({
    mutationFn: (setId: string | null) => client.social.queues.followSet({ connectionId, setId }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.social.key() }),
  });
  const groups = (sets.data ?? []).filter((s) => s.queue && s.connectionIds.includes(connectionId) && s.id !== followsSet?.id);
  if (!followsSet && groups.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {followsSet ? <Badge variant="secondary">{t('queueFollows', { name: followsSet.name })}</Badge> : <Badge variant="outline">{t('queueOwn')}</Badge>}
        {canEdit && followsSet && (
          <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={unsaved || follow.isPending} onClick={() => follow.mutate(null)}>
            {t('queueUseOwn')}
          </Button>
        )}
        {canEdit &&
          groups.map((g) => (
            <Button
              key={g.id}
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              disabled={unsaved || follow.isPending}
              onClick={() => follow.mutate(g.id)}
            >
              {t('queueUseGroup', { name: g.name })}
            </Button>
          ))}
      </div>
      {followsSet && canEdit && <p className="text-xs text-subtle-foreground">{t('queueFollowsHint')}</p>}
      {canEdit && groups.length > 0 && <p className="text-xs text-subtle-foreground">{unsaved ? t('saveQueueFirst') : t('queueUseGroupHint')}</p>}
      {follow.error && <ErrorText>{errorMessage(follow.error)}</ErrorText>}
    </div>
  );
}

// The composer's one-click pick: each set selects its channels that are live.
export function ChannelSetPicker({ live, onPick }: { live: readonly { id: string }[]; onPick: (ids: string[]) => void }) {
  const t = useTranslations('social.channelSets');
  const sets = useQuery(orpc.social.channelSets.list.queryOptions({ input: {} }));
  const liveIds = new Set(live.map((c) => c.id));
  const usable = (sets.data ?? []).map((s) => ({ ...s, connectionIds: s.connectionIds.filter((id) => liveIds.has(id)) })).filter((s) => s.connectionIds.length > 0);
  if (usable.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>{t('pick')}</span>
      {usable.map((s) => (
        <Button key={s.id} type="button" variant="outline" size="sm" onClick={() => onPick(s.connectionIds)}>
          {s.name}
        </Button>
      ))}
    </div>
  );
}
