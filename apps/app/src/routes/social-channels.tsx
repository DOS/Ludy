// Connected channels: single-column 2-tab layout (Channels + Publishing settings), Buffer/Hootsuite Connect Dialog,
// Nuelink 3-column empty-state grid, and per-channel settings in a right-side Sheet (#6957).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { SOCIAL_QUEUE_SLOTS_MAX, type FacebookHubPageCandidate } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { ChannelAvatar } from '../components/channel-avatar.tsx';
import {
  ConnectPlatformGrid,
  SocialConnectDialog,
  needsFocusedStep,
  type ConnectPlatformId,
  type ConnectPrefill,
  type EnabledPlatforms,
  type OAuthProvider,
} from '../components/social-connect-dialog.tsx';
import { DateInput } from '../components/date-input.tsx';
import { TimeInput } from '../components/time-input.tsx';
import { VoiceEditor } from '../components/social-brand-voice.tsx';
import { WatermarkCard } from '../components/social-watermark.tsx';
import { ReportBrandingCard } from '../components/social-report-branding.tsx';
import { ChatAlertCard } from '../components/social-chat-alert.tsx';
import { ChannelDisconnectConfirm } from '../components/social-channel-disconnect.tsx';
import {
  ChannelBulkCheckbox,
  ChannelBulkDisconnectDialog,
  ChannelBulkToolbar,
  filterChannels,
  type BulkDisconnectResult,
} from '../components/social-channel-bulk-disconnect.tsx';
import { ShareCard } from '../components/social-share.tsx';
import { PublishHoldCard } from '../components/social-publish-hold.tsx';
import { BannedWordsCard } from '../components/social-banned-words.tsx';
import { ReviewChecklistCard } from '../components/social-review-checklist.tsx';
import { ChannelAccessCard, useChannelScope } from '../components/social-channel-access.tsx';
import { ChannelSetsCard, QueueFollow } from '../components/social-channel-sets.tsx';
import { TelegramChats } from '../components/social-telegram-chats.tsx';
import { SignatureEditor } from '../components/social-signature.tsx';
import { QueueCopy, QueueSuggestButton } from '../components/social-queue-tools.tsx';
import { QUEUE_ZONES as ZONES, WEEKDAYS, dayKeyOf, queueRoom, slotsToAdd } from '../lib/social-queue-slots.ts';
import { ErrorText, PageHeader, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isSameOrgForCache } from '../lib/optimistic-session.ts';
import { isAdOAuthProvider } from '../lib/ads.ts';
import { getConfig } from '../lib/auth.ts';
import { YoutubeCommentsPanel } from '../components/youtube-comments-panel.tsx';
import { CalendarFeedCard } from '../components/social-calendar-feed.tsx';
import { SocialApiKeysCard } from '../components/social-api-keys-card.tsx';
import { WebChatWidgetCard } from '../components/web-chat-widget-card.tsx';
import { OccasionsCard } from '../components/social-occasions-card.tsx';
import { PlanReviewCard } from '../components/social-plan-review.tsx';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { toast } from '../lib/toast.ts';
import { connectSplit, isMessagingOnly, lastSocialList, minuteLabel, parseMinute, providerName, zoneLabel } from '../lib/social.ts';
import { shuffleRange } from '../lib/social-queue-order.ts';
import type { QueueSuggestion } from '../lib/social-best-time.ts';
import { copySlots } from '../lib/social-queue-copy.ts';

type Channel = Awaited<ReturnType<typeof orpc.channels.list.call>>[number];
type Slot = { weekday: number; minute: number; label?: string; labelId?: string | null };

const CHANNEL_TONE = { active: 'success', expired: 'warning', error: 'destructive', revoked: 'outline' } as const;
// Platforms whose tokens Ludy cannot renew: the member reconnects before the date, and is warned two weeks ahead.
const NO_RENEWAL: readonly string[] = ['linkedin', 'linkedin_page'];
const WARN_BEFORE_MS = 14 * 86_400_000;
// The windows the low-queue warning offers (#1079); a queue keeps any other value it already has (1 to 30).
const LOW_DAYS = [1, 2, 3, 5, 7, 10, 14, 21, 30];

// How many different people approve a post for this channel before it may be scheduled (S9 review policy).
// loading: the policies are still being read, so the select waits instead of showing the default.
function ReviewPolicy({ channel, required, reminders, shortLinks, fourEyes, clientApproval, canEdit, canOwn, loading }: { channel: Channel; required: number; reminders: boolean; shortLinks: boolean; fourEyes: boolean; clientApproval: boolean; canEdit: boolean; canOwn: boolean; loading: boolean }) {
  const t = useTranslations('social');
  const set = useMutation({
    mutationFn: (approvalsRequired: number) => client.social.policies.set({ connectionId: channel.id, approvalsRequired }),
    onSuccess: () => void queryClient.invalidateQueries(),
  });
  // Reminders of posts waiting for review (#703), on unless turned off.
  const remind = useMutation({
    mutationFn: (reviewReminders: boolean) => client.social.policies.setReminders({ connectionId: channel.id, reviewReminders }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: orpc.social.policies.list.key() }),
  });
  const remindOn = remind.isPending && remind.variables !== undefined ? remind.variables : reminders;
  // Ludy's short links with click counts (#706), off unless turned on.
  const shorten = useMutation({
    mutationFn: (on: boolean) => client.social.policies.setShortLinks({ connectionId: channel.id, shortLinks: on }),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: orpc.social.policies.list.key() }),
  });
  const shortOn = shorten.isPending && shorten.variables !== undefined ? shorten.variables : shortLinks;
  // Four-eyes (#740): owners only, since turning it off weakens review.
  const eyes = useMutation({
    mutationFn: (on: boolean) => client.social.policies.setFourEyes({ connectionId: channel.id, fourEyes: on }),
    onSettled: () => void queryClient.invalidateQueries(),
  });
  const eyesOn = eyes.isPending && eyes.variables !== undefined ? eyes.variables : fourEyes;
  // The client's approval on a review link as a step (#770): owners only, like four-eyes.
  const clientStep = useMutation({
    mutationFn: (on: boolean) => client.social.policies.setClientApproval({ connectionId: channel.id, clientApproval: on }),
    onSettled: () => void queryClient.invalidateQueries(),
  });
  const clientOn = clientStep.isPending && clientStep.variables !== undefined ? clientStep.variables : clientApproval;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`policy-${channel.id}`} className="text-sm font-medium text-muted-foreground">
        {t('policyTitle')}
      </Label>
      <NativeSelect
        id={`policy-${channel.id}`}
        size="sm"
        className="w-full max-w-xs"
        value={String(required)}
        disabled={loading || !canEdit || set.isPending || channel.status === 'revoked'}
        onChange={(e) => set.mutate(Number(e.target.value))}
      >
        {[1, 2, 3].map((n) => (
          <NativeSelectOption key={n} value={String(n)}>
            {t('policyApprovals', { count: String(n) })}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <p className="text-xs text-subtle-foreground">{t(canEdit ? 'policyHint' : 'policyAdmins')}</p>
      {set.error && <ErrorText>{errorMessage(set.error)}</ErrorText>}
      <label className="flex items-start gap-2 pt-1 text-sm text-muted-foreground">
        <Checkbox
          className="mt-0.5"
          checked={remindOn}
          disabled={loading || !canEdit || remind.isPending || channel.status === 'revoked'}
          onCheckedChange={(checked) => remind.mutate(checked === true)}
        />
        <span>
          {t('remindersLabel')}
          <span className="block text-xs text-subtle-foreground">{t('remindersHint')}</span>
        </span>
      </label>
      {remind.error && <ErrorText>{errorMessage(remind.error)}</ErrorText>}
      <label className="flex items-start gap-2 pt-1 text-sm text-muted-foreground">
        <Checkbox className="mt-0.5" checked={shortOn} disabled={loading || !canEdit || shorten.isPending || channel.status === 'revoked'} onCheckedChange={(checked) => shorten.mutate(checked === true)} />
        <span>
          {t('shortLinksLabel')}
          <span className="block text-xs text-subtle-foreground">{t('shortLinksHint')}</span>
        </span>
      </label>
      {shorten.error && <ErrorText>{errorMessage(shorten.error)}</ErrorText>}
      <label className="flex items-start gap-2 pt-1 text-sm text-muted-foreground">
        <Checkbox className="mt-0.5" checked={eyesOn} disabled={loading || !canOwn || eyes.isPending || channel.status === 'revoked'} onCheckedChange={(checked) => eyes.mutate(checked === true)} />
        <span>
          {t('fourEyesLabel')}
          <span className="block text-xs text-subtle-foreground">{t(canOwn ? 'fourEyesHint' : 'fourEyesOwners')}</span>
        </span>
      </label>
      {eyes.error && <ErrorText>{errorMessage(eyes.error)}</ErrorText>}
      <label className="flex items-start gap-2 pt-1 text-sm text-muted-foreground">
        <Checkbox className="mt-0.5" checked={clientOn} disabled={loading || !canOwn || clientStep.isPending || channel.status === 'revoked'} onCheckedChange={(checked) => clientStep.mutate(checked === true)} />
        <span>
          {t('clientApprovalLabel')}
          <span className="block text-xs text-subtle-foreground">{t(canOwn ? 'clientApprovalHint' : 'fourEyesOwners')}</span>
        </span>
      </label>
      {clientStep.error && <ErrorText>{errorMessage(clientStep.error)}</ErrorText>}
    </div>
  );
}

function QueueEditor({ channel, canEdit, copyTargets }: { channel: Channel; canEdit: boolean; copyTargets: readonly Channel[] }) {
  const t = useTranslations('social');
  const locale = useLocale();
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const queueQueryOpts = orpc.social.queues.get.queryOptions({ input: { connectionId: channel.id } });
  const queue = useQuery(queueQueryOpts);
  const queueQueryKey = queueQueryOpts.queryKey;
  const activeSessionRef = useRef({ slug, mounted: true });
  activeSessionRef.current.slug = slug;
  useEffect(() => {
    activeSessionRef.current.mounted = true;
    return () => {
      activeSessionRef.current.mounted = false;
    };
  }, []);
  const [draft, setDraft] = useState<{ timeZone: string; slots: Slot[] } | null>(null);
  const [weekday, setWeekday] = useState(1);
  const [time, setTime] = useState('09:00');
  // A content category (#745): the label a new slot is kept for; '' is an open slot.
  const [category, setCategory] = useState('');
  // Slots the draft took from the best times (#1166), by weekday:minute, until it is saved.
  const [suggested, setSuggested] = useState<Map<string, QueueSuggestion>>(new Map());
  const labels = useQuery(orpc.social.labels.list.queryOptions({ input: {} }));
  const labelName = new Map((labels.data ?? []).map((l) => [l.id, l.name]));
  const current = draft ?? (queue.data ? { timeZone: queue.data.timeZone ?? 'Asia/Ho_Chi_Minh', slots: queue.data.slots.map((s) => ({ weekday: s.weekday, minute: s.minute, ...(s.label ? { label: s.label } : {}), ...(s.labelId ? { labelId: s.labelId } : {}) })) } : null);
  const save = useMutation({
    mutationFn: (next: { timeZone: string; slots: Slot[]; paused?: boolean; lowDays?: number | null }) => client.social.queues.set({ connectionId: channel.id, ...next }),
    onMutate: async (next) => {
      const sessionSlug = activeSessionRef.current.slug;
      await queryClient.cancelQueries({ queryKey: queueQueryKey });
      const previousQueue = queryClient.getQueryData(queueQueryKey);
      if (next.paused !== undefined || next.lowDays !== undefined) {
        queryClient.setQueryData(queueQueryKey, (old: typeof queue.data) =>
          old
            ? {
                ...old,
                ...(next.paused !== undefined ? { paused: next.paused } : {}),
                ...(next.lowDays !== undefined ? { lowDays: next.lowDays } : {}),
              }
            : old,
        );
      }
      return { sessionSlug, previousQueue };
    },
    onError: (_err, _vars, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      if (ctx?.previousQueue !== undefined) {
        queryClient.setQueryData(queueQueryKey, (currentData: unknown) =>
          currentData === undefined ? currentData : ctx.previousQueue,
        );
      }
    },
    onSuccess: () => {
      if (!activeSessionRef.current.mounted) return;
      setDraft(null);
      setSuggested(new Map());
    },
    onSettled: (_data, _err, _vars, ctx) => {
      if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
      void queryClient.invalidateQueries({ queryKey: queueQueryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.social.queues.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.social.posts.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.social.channelSets.key() });
    },
  });
  if (queue.isLoading || !current) return <Spinner />;
  const sorted = current.slots.toSorted((a, b) => a.weekday - b.weekday || a.minute - b.minute);
  const followsSet = queue.data?.followsSet ?? null;
  // The server's limit (#1172): the helpers add only as many slots as the queue has room for, and say why at the limit.
  const full = queueRoom(current.slots.length) === 0;
  const fullHint = `queue-full-${channel.id}`;
  const withCategory = (s: { weekday: number; minute: number }) => ({ weekday: s.weekday, minute: s.minute, ...(category ? { labelId: category } : {}) });
  const add = () => {
    const minute = parseMinute(time);
    const fresh = minute === null ? [] : slotsToAdd(current.slots, [withCategory({ weekday, minute })]);
    if (fresh.length > 0) setDraft({ ...current, slots: [...current.slots, ...fresh] });
  };
  const everyDay = () => {
    const minute = parseMinute(time);
    const fresh = minute === null ? [] : slotsToAdd(current.slots, WEEKDAYS.map((d) => withCategory({ weekday: d, minute })));
    if (fresh.length > 0) setDraft({ ...current, slots: [...current.slots, ...fresh] });
  };
  // The suggestions join the draft as open slots, or kept for the category picked, like a slot added by hand.
  const suggest = (list: QueueSuggestion[]) => {
    const fresh = slotsToAdd(current.slots, list);
    if (fresh.length === 0) return;
    setDraft({ ...current, slots: [...current.slots, ...fresh.map(withCategory)] });
    setSuggested(new Map([...(draft ? suggested : []), ...fresh.map((x) => [`${x.weekday}:${x.minute}`, x] as const)]));
  };
  const keyOf = (s: { weekday: number; minute: number }) => `${s.weekday}:${s.minute}`;
  const suggestedNow = draft ? current.slots.filter((s) => suggested.has(keyOf(s))).length : 0;
  const paused = queue.data?.paused ?? false;
  const lowDays = queue.data?.lowDays ?? null;
  return (
    <div className="space-y-3">
      <QueueFollow connectionId={channel.id} followsSet={followsSet} canEdit={canEdit} unsaved={Boolean(draft)} />
      {paused && <p className="text-xs text-warning">{t('queuePausedNote')}</p>}
      {!paused && queue.data?.low && lowDays !== null && (
        <p className="text-xs text-warning">
          {t('queueLowNote', { days: lowDays })}{' '}
          <Link to="/$slug/social/new" params={{ slug }} search={{ channel: channel.id }} className="font-medium underline underline-offset-2 hover:text-foreground">
            {t('queueLowFill')}
          </Link>
        </p>
      )}
      {canEdit && queue.data?.queueId && (() => {
        const disabled = Boolean(draft) || save.isPending;
        const pauseLabel = (
          <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
            <Checkbox checked={paused} disabled={disabled} onCheckedChange={(checked) => save.mutate({ ...current, paused: checked === true })} />
            {t('pauseQueue')}
          </label>
        );
        return draft ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="inline-flex rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                />
              }
            >
              {pauseLabel}
            </TooltipTrigger>
            <TooltipContent>{t('saveQueueFirst')}</TooltipContent>
          </Tooltip>
        ) : (
          pauseLabel
        );
      })()}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <Label className="text-xs" htmlFor={`queue-tz-${channel.id}`}>
            {t('timeZone')}
          </Label>
          <NativeSelect id={`queue-tz-${channel.id}`} size="sm" className="w-full" value={current.timeZone} disabled={!canEdit} onChange={(e) => setDraft({ ...current, timeZone: e.target.value })}>
            {[...new Set([current.timeZone, ...ZONES])].map((z) => (
              <NativeSelectOption key={z} value={z}>
                {zoneLabel(z, locale)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {queue.data?.queueId && (
          <div className="space-y-1">
            <div className="flex items-center gap-1">
              <Label className="text-xs" htmlFor={`queue-low-${channel.id}`}>
                {t('queueLowLabel')}
              </Label>
              <InfoPopover label={t('queueLowLabel')} side="top" align="start">
                <p>{draft ? t('saveQueueFirst') : t('queueLowHint')}</p>
              </InfoPopover>
            </div>
            <NativeSelect
              id={`queue-low-${channel.id}`}
              size="sm"
              className="w-full"
              value={lowDays === null ? '' : String(lowDays)}
              disabled={!canEdit || Boolean(draft) || save.isPending}
              onChange={(e) => save.mutate({ ...current, lowDays: e.target.value === '' ? null : Number(e.target.value) })}
            >
              <NativeSelectOption value="">{t('queueLowOff')}</NativeSelectOption>
              {[...new Set([...LOW_DAYS, ...(lowDays === null ? [] : [lowDays])])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <NativeSelectOption key={n} value={String(n)}>
                    {t('queueLowDays', { count: n })}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </div>
        )}
      </div>
      {sorted.length === 0 ? (
        <p className="text-xs text-subtle-foreground">{t('noSlots')}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {sorted.map((s) => {
            // A slot from the suggestions, until the draft is saved: dashed, with why it was suggested.
            const hint = draft ? suggested.get(keyOf(s)) : undefined;
            const slotChip = (
              <span
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-lg border bg-background px-2 py-1 text-xs text-foreground',
                  hint && 'border-dashed border-primary',
                )}
              >
                {t(`weekday.${dayKeyOf(s.weekday)}`)} <span className="font-mono tabular-nums">{minuteLabel(s.minute)}</span>
                {s.labelId && <span className="text-subtle-foreground">· {labelName.get(s.labelId) ?? t('queueCategoryGone')}</span>}
                {canEdit && (
                  <button
                    type="button"
                    aria-label={t('removeSlot')}
                    className="inline-flex min-h-6 min-w-6 items-center justify-center rounded text-subtle-foreground hover:text-destructive focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11 max-md:min-w-11"
                    onClick={() => setDraft({ ...current, slots: current.slots.filter((x) => !(x.weekday === s.weekday && x.minute === s.minute)) })}
                  >
                    <ProjectIcon name="remove" className="size-3.5" />
                  </button>
                )}
              </span>
            );
            if (!hint) return <span key={keyOf(s)}>{slotChip}</span>;
            return (
              <Tooltip key={keyOf(s)}>
                <TooltipTrigger render={slotChip} />
                <TooltipContent>{t('queueTools.suggestedSlot', { engagement: f.number(Math.round(hint.engagement)), posts: String(hint.posts) })}</TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      )}
      {suggestedNow > 0 && (
        <p role="status" className="text-xs text-muted-foreground">
          {t('queueTools.suggested', { count: suggestedNow, zone: zoneLabel(current.timeZone, locale) })}
        </p>
      )}
      {canEdit && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect size="sm" value={String(weekday)} onChange={(e) => setWeekday(Number(e.target.value))} aria-label={t('weekdayLabel')}>
              {WEEKDAYS.map((d) => (
                <NativeSelectOption key={d} value={String(d)}>
                  {t(`weekday.${dayKeyOf(d)}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <TimeInput value={time} onChange={setTime} className="w-28" inputClassName="h-7" aria-label={t('timeLabel')} />
            {(labels.data?.length ?? 0) > 0 && (
              <div className="flex items-center gap-1">
                <NativeSelect size="sm" value={category} onChange={(e) => setCategory(e.target.value)} aria-label={t('queueCategory')}>
                  <NativeSelectOption value="">{t('queueCategoryOpen')}</NativeSelectOption>
                  {(labels.data ?? []).map((l) => (
                    <NativeSelectOption key={l.id} value={l.id}>
                      {t('queueCategoryFor', { label: l.name })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <InfoPopover label={t('queueCategory')} side="top" align="start">
                  <p>{t('queueCategoryHint')}</p>
                </InfoPopover>
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={full} aria-describedby={full ? fullHint : undefined} onClick={add}>
              {t('addSlot')}
            </Button>
            <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={full} aria-describedby={full ? fullHint : undefined} onClick={everyDay}>
              {t('addEveryDay')}
            </Button>
            <QueueSuggestButton connectionId={channel.id} timeZone={current.timeZone} slots={current.slots} full={full} fullHint={fullHint} onSuggest={suggest} />
            <Button size="sm" className="max-md:min-h-11" disabled={!draft || save.isPending} onClick={() => draft && save.mutate(draft)}>
              {t('saveQueue')}
            </Button>
          </div>
        </div>
      )}
      {canEdit && full && (
        <p id={fullHint} className="text-xs text-warning">
          {t('queueFull', { max: String(SOCIAL_QUEUE_SLOTS_MAX) })}
        </p>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      {!draft && (queue.data?.nextFree.length ?? 0) > 0 && (
        <p className="text-xs text-subtle-foreground">{t('nextFree', { list: (queue.data?.nextFree ?? []).map((s) => f.dateTime(s)).join(', ') })}</p>
      )}
      {canEdit && queue.data?.queueId && <QueueShuffle connectionId={channel.id} timeZone={queue.data.timeZone ?? current.timeZone} unsaved={Boolean(draft)} />}
      <QueueCopy
        source={channel}
        saved={queue.data?.queueId && queue.data.timeZone ? { timeZone: queue.data.timeZone, slots: copySlots(queue.data.slots) } : null}
        targets={copyTargets}
        unsaved={Boolean(draft)}
        canEdit={canEdit}
      />
    </div>
  );
}

// Shuffling the queue (#1020): the scheduled posts waiting in it trade their times, all of them or those of a few days.
function QueueShuffle({ connectionId, timeZone, unsaved }: { connectionId: string; timeZone: string; unsaved: boolean }) {
  const t = useTranslations('social');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const range = shuffleRange(from, to, timeZone);
  const shuffle = useMutation({
    mutationFn: () => client.social.queues.shuffle({ connectionId, ...range }),
    onSuccess: () => void queryClient.invalidateQueries(),
  });
  return (
    <div className="space-y-2 border-t pt-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label className="text-xs" htmlFor={`shuffle-from-${connectionId}`}>
            {t('shuffleFrom')}
          </Label>
          <DateInput id={`shuffle-from-${connectionId}`} value={from} onChange={setFrom} className="w-36" inputClassName="h-7" />
        </div>
        <div className="space-y-1">
          <Label className="text-xs" htmlFor={`shuffle-to-${connectionId}`}>
            {t('shuffleTo')}
          </Label>
          <DateInput id={`shuffle-to-${connectionId}`} value={to} min={from || undefined} onChange={setTo} className="w-36" inputClassName="h-7" />
        </div>
        {(() => {
          const shuffleButton = (
            <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={unsaved || !range || shuffle.isPending} onClick={() => shuffle.mutate()}>
              {t('shuffleQueue')}
            </Button>
          );
          return unsaved ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="inline-flex rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
                  />
                }
              >
                {shuffleButton}
              </TooltipTrigger>
              <TooltipContent>{t('saveQueueFirst')}</TooltipContent>
            </Tooltip>
          ) : (
            shuffleButton
          );
        })()}
      </div>
      <p className="text-xs text-subtle-foreground">{t('shuffleHint')}</p>
      {!range && <ErrorText>{t('shuffleRangeInvalid')}</ErrorText>}
      {shuffle.data && (
        <p role="status" className="text-xs text-muted-foreground">
          {shuffle.data.moved.length > 0 ? t('shuffled', { count: shuffle.data.moved.length }) : t('shuffledNone')}
        </p>
      )}
      {shuffle.error && <ErrorText>{errorMessage(shuffle.error)}</ErrorText>}
    </div>
  );
}

export function SocialChannelsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const isAdmin = role === 'owner' || role === 'admin';
  const aiOn = getConfig().aiEnabled === true;
  const voices = useQuery(orpc.social.brandVoices.list.queryOptions({ input: {} }));
  const orgVoice = voices.data?.find((v) => v.connectionId === null);
  const channelVoice = new Map((voices.data ?? []).filter((v) => v.connectionId !== null).map((v) => [v.connectionId as string, v]));
  const listed = useQuery(orpc.channels.list.queryOptions({ input: { includeMessaging: true } }));
  // A member limited to some channels (#1081) sees those here: the others' queues and settings are not theirs.
  const scope = useChannelScope();
  const channels = { ...listed, data: listed.data?.filter((c) => scope.allows(c.id)), isLoading: listed.isLoading || scope.loading };
  // The channels a post can go to: a messaging-only one (WhatsApp, #3131) has none of the publishing settings the cards below are for.
  const publishing = (channels.data ?? []).filter((c) => !isMessagingOnly(c.provider));
  const policyRows = useQuery(orpc.social.policies.list.queryOptions({ input: {} }));
  const policies = new Map((policyRows.data ?? []).map((p) => [p.connectionId, p.approvalsRequired]));
  const reminders = new Map((policyRows.data ?? []).map((p) => [p.connectionId, p.reviewReminders]));
  const shortLinks = new Map((policyRows.data ?? []).map((p) => [p.connectionId, p.shortLinks]));
  const fourEyes = new Map((policyRows.data ?? []).map((p) => [p.connectionId, p.fourEyes]));
  const clientApproval = new Map((policyRows.data ?? []).map((p) => [p.connectionId, p.clientApproval]));
  const signatures = new Map((policyRows.data ?? []).map((p) => [p.connectionId, p.signature]));

  const [confirming, setConfirming] = useState<string | null>(null);
  const [settingsChannelId, setSettingsChannelId] = useState<string | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [connectPlatform, setConnectPlatform] = useState<ConnectPlatformId | null>(null);
  const [connectPrefill, setConnectPrefill] = useState<ConnectPrefill | undefined>(undefined);
  const [channelSearch, setChannelSearch] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false);
  const [bulkResult, setBulkResult] = useState<BulkDisconnectResult | null>(null);
  const [fbHubNotice, setFbHubNotice] = useState<{ message: string; comments: boolean } | null>(null);
  const [fbHubActiveId, setFbHubActiveId] = useState<string | null>(null);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;

  const channelCfg = getConfig().channels;
  // Ad platforms (meta_ads) are connected from the Ads screen, never here.
  const oauth = (channelCfg?.oauth ?? []).filter((p) => !isAdOAuthProvider(p)) as OAuthProvider[];
  const { ready: readyPlatforms, unavailable } = connectSplit(oauth);
  const enabled: EnabledPlatforms = {
    readyOAuth: readyPlatforms as OAuthProvider[],
    unavailableOAuth: unavailable,
    bluesky: channelCfg?.bluesky ?? false,
    mastodon: channelCfg?.mastodon ?? false,
    wordpress: channelCfg?.wordpress ?? false,
    telegram: channelCfg?.telegram ?? false,
    whatsapp: channelCfg?.whatsapp ?? false,
    discord: channelCfg?.discord ?? false,
    sandbox: channelCfg?.sandbox ?? false,
  };

  // The provider's dialog runs in this tab; it comes back to the callback screen, which finishes the attempt.
  const start = useMutation({
    mutationFn: ({ provider, comments }: { provider: OAuthProvider; comments?: boolean }) =>
      client.channels.oauthStart({ provider, ...(comments ? { comments: true } : {}) }),
    onSuccess: (attempt) => {
      rememberOAuthAttempt(attempt.state, slug);
      window.location.assign(attempt.authorizeUrl);
    },
  });

  const waiting = useQuery(orpc.social.channels.waiting.queryOptions({ input: {} }));
  const pausedOn = new Map((waiting.data ?? []).map((w) => [w.connectionId, w.paused]));
  const avatarRows = useQuery(orpc.social.channels.avatars.queryOptions({ input: {} }));
  const avatars = new Map((avatarRows.data ?? []).map((a) => [a.connectionId, a.avatarDataUrl]));
  const hasFacebookPage = (channels.data ?? []).some((c) => c.provider === 'facebook_page');
  const anyFacebookPageHasComments = (channels.data ?? []).some(
    (c) =>
      c.provider === 'facebook_page' &&
      (c.scopes.includes('pages_read_user_content') ||
        c.scopes.includes('pages_messaging') ||
        c.scopes.includes('leads_retrieval')) &&
      c.scopes.includes('pages_manage_metadata'),
  );
  const hasAvatarChannels = (channels.data ?? []).some((c) => c.provider === 'facebook_page' || c.provider === 'instagram');
  const fbHubPages = useQuery({
    ...orpc.channels.facebookHubPages.queryOptions({ input: {} }),
    enabled: isAdmin && oauth.includes('facebook_page') && hasFacebookPage,
    staleTime: 60_000,
    retry: false,
  });
  const fbHubAddablePages = (fbHubPages.data?.available ? fbHubPages.data.pages : []).filter((p) => p.status === 'not_connected');
  const fbHubConnect = useMutation({
    mutationFn: (input: {
      slug: string;
      externalAccountId: string;
      sourceConnectionId?: string | undefined;
      requireComments?: boolean | undefined;
      oauthComments?: boolean | undefined;
      redirectOnNoHub?: boolean | undefined;
    }) => {
      setFbHubActiveId(input.externalAccountId);
      setFbHubNotice(null);
      return client.channels.facebookHubConnect({
        externalAccountId: input.externalAccountId,
        ...(input.sourceConnectionId ? { sourceConnectionId: input.sourceConnectionId } : {}),
        ...(input.requireComments !== undefined ? { requireComments: input.requireComments } : {}),
      });
    },
    onSuccess: (res, vars) => {
      if (vars.slug !== activeSlugRef.current) return;
      if (res.status === 'connected') {
        setConnectOpen(false);
        setFbHubNotice(null);
        const msgKey =
          res.webhookStatus === 'failed'
            ? 'fbHub.webhookWarningToast'
            : res.reconnected
              ? 'fbHub.reconnectedToast'
              : 'fbHub.connectedToast';
        toast(t(msgKey, { name: res.displayName }), res.webhookStatus === 'failed' ? 'error' : 'success');
        void queryClient.invalidateQueries({ queryKey: orpc.channels.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.channels.facebookHubPages.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.social.channels.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.social.policies.list.key() });
        return;
      }
      if (res.reason === 'hub_not_configured' || res.reason === 'no_hub_grant') {
        if (vars.redirectOnNoHub !== false) {
          const fallbackComments = vars.oauthComments ?? vars.requireComments;
          start.mutate({ provider: 'facebook_page', ...(fallbackComments ? { comments: true } : {}) });
        }
        return;
      }
      const messageKey =
        res.reason === 'missing_scopes'
          ? 'fbHub.fallbackMissingScopes'
          : res.reason === 'page_not_in_grant'
            ? 'fbHub.fallbackNotInGrant'
            : res.reason === 'provider_error'
              ? 'fbHub.fallbackProviderError'
              : 'fbHub.fallbackReauth';
      setFbHubNotice({ message: t(messageKey), comments: Boolean(vars.oauthComments ?? vars.requireComments) });
      void queryClient.invalidateQueries({ queryKey: orpc.channels.facebookHubPages.key() });
    },
    onSettled: (_data, _err, vars) => {
      if (vars.slug !== activeSlugRef.current) return;
      setFbHubActiveId(null);
    },
  });
  const resetFbHubConnect = fbHubConnect.reset;
  useEffect(() => {
    setFbHubNotice(null);
    setFbHubActiveId(null);
    resetFbHubConnect();
  }, [slug, resetFbHubConnect]);
  const [avatarSyncNotice, setAvatarSyncNotice] = useState<'queued' | 'none' | null>(null);
  const avatarSyncTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (avatarSyncTimer.current !== null) window.clearTimeout(avatarSyncTimer.current);
    },
    [],
  );
  const syncAvatars = useMutation({
    mutationFn: () => client.social.channels.syncAvatars({}),
    onSuccess: (res) => {
      setAvatarSyncNotice(res.queued ? 'queued' : 'none');
      if (res.queued) {
        if (avatarSyncTimer.current !== null) window.clearTimeout(avatarSyncTimer.current);
        avatarSyncTimer.current = window.setTimeout(() => {
          avatarSyncTimer.current = null;
          void queryClient.invalidateQueries({ queryKey: orpc.social.channels.avatars.key() });
        }, 2500);
      }
    },
  });

  const openConnectDialog = (platform: ConnectPlatformId | null, prefill?: ConnectPrefill) => {
    setConnectPlatform(platform);
    setConnectPrefill(prefill);
    setConnectOpen(true);
  };

  const handleGridPick = (platform: ConnectPlatformId) => {
    if (!needsFocusedStep(platform, enabled.readyOAuth)) {
      start.mutate({ provider: platform as OAuthProvider });
      return;
    }
    openConnectDialog(platform);
  };

  const canReconnect = (c: Channel) =>
    isAdmin &&
    c.status !== 'revoked' &&
    (c.provider === 'bluesky'
      ? enabled.bluesky
      : c.provider === 'telegram'
        ? enabled.telegram
        : c.provider === 'whatsapp'
          ? enabled.whatsapp
          : c.provider === 'mastodon'
            ? enabled.mastodon
            : c.provider === 'discord'
              ? enabled.discord
              : c.provider === 'wordpress'
                ? enabled.wordpress
                : oauth.includes(c.provider as OAuthProvider));

  const reconnect = (c: Channel) => {
    if (c.provider === 'bluesky') {
      openConnectDialog('bluesky', { blueskyHandle: c.displayName.replace(/^@/, '') });
      return;
    }
    if (c.provider === 'telegram') {
      openConnectDialog('telegram');
      return;
    }
    if (c.provider === 'whatsapp') {
      openConnectDialog('whatsapp', { whatsappPhoneNumberId: c.externalAccountId });
      return;
    }
    if (c.provider === 'discord') {
      openConnectDialog('discord');
      return;
    }
    if (c.provider === 'mastodon') {
      openConnectDialog('mastodon', { mastodonInstance: c.displayName.match(/@([^@\s)]+)\)$/)?.[1] ?? '' });
      return;
    }
    if (c.provider === 'wordpress') {
      openConnectDialog('wordpress', { wordpressSite: `https://${c.externalAccountId}` });
      return;
    }
    if (oauth.includes(c.provider as OAuthProvider)) {
      const comments =
        (c.provider === 'facebook_page' &&
          (c.scopes.includes('pages_read_user_content') ||
            c.scopes.includes('pages_messaging') ||
            c.scopes.includes('leads_retrieval')) &&
          c.scopes.includes('pages_manage_metadata')) ||
        (c.provider === 'instagram' && (c.scopes.includes('instagram_manage_comments') || c.scopes.includes('instagram_manage_messages')) && c.scopes.includes('pages_manage_metadata')) ||
        (c.provider === 'threads' && c.scopes.includes('threads_read_replies'));
      if (c.provider === 'facebook_page') {
        if (fbHubPages.data?.available === false && fbHubPages.data.reason === 'hub_not_configured') {
          start.mutate({ provider: 'facebook_page', ...(comments ? { comments: true } : {}) });
          return;
        }
        fbHubConnect.mutate({
          slug,
          externalAccountId: c.externalAccountId,
          sourceConnectionId: c.id,
          requireComments: undefined,
          oauthComments: comments,
          redirectOnNoHub: true,
        });
        return;
      }
      start.mutate({ provider: c.provider as OAuthProvider, ...(comments ? { comments: true } : {}) });
    }
  };

  const settingsChannel = (channels.data ?? []).find((c) => c.id === settingsChannelId) ?? null;
  const connectedCount = channels.data?.length ?? 0;
  const isSelecting = selecting && isAdmin && connectedCount > 1;
  const visibleChannels = filterChannels(channels.data ?? [], connectedCount >= 6 ? channelSearch : '');
  const selectedTargets = (channels.data ?? []).filter((c) => selectedIds.has(c.id));

  const toggleSelectedChannel = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  return (
    <>
      <PageHeader
        title={t('channelsTitle')}
        subtitle={t('channelsSubtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <Button size="lg" className="max-md:min-h-11" onClick={() => openConnectDialog(null)} data-testid="add-channel-button">
                {t('connect.addChannel')}
              </Button>
            )}
            <Link
              to="/$slug/social"
              params={{ slug }}
              search={lastSocialList(slug)}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'max-md:min-h-11')}
            >
              {t('back')}
            </Link>
          </div>
        }
      />

      <Tabs defaultValue="channels" className="gap-5">
        <div className="scroll-fade-x overflow-x-auto border-b border-border [scroll-padding-inline:0.75rem]">
          <TabsList variant="line" className="min-w-max flex-nowrap justify-start">
            <TabsTrigger value="channels" className="flex-none px-3 whitespace-nowrap max-md:min-h-11">
              {t('channelsTab.channels')}
              {connectedCount > 0 && <span className="ml-1.5 rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">{connectedCount}</span>}
            </TabsTrigger>
            <TabsTrigger value="settings" className="flex-none px-3 whitespace-nowrap max-md:min-h-11">
              {t('channelsTab.settings')}
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="channels" className="space-y-4">
          {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
          {fbHubConnect.error && <ErrorText>{errorMessage(fbHubConnect.error)}</ErrorText>}
          {isAdmin && (fbHubNotice || fbHubPages.data?.reason === 'reauth_required') && (
            <Card className="flex flex-col gap-3 border-warning/40 bg-warning/5 p-4 sm:flex-row sm:items-center sm:justify-between" role="status" data-testid="fb-hub-reauth-banner">
              <p className="text-sm text-foreground">{fbHubNotice?.message ?? t('fbHub.reauthBanner')}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 max-md:min-h-11"
                disabled={start.isPending || fbHubConnect.isPending}
                onClick={() =>
                  start.mutate({
                    provider: 'facebook_page',
                    ...(fbHubNotice?.comments ?? anyFacebookPageHasComments ? { comments: true } : {}),
                  })
                }
                data-testid="fb-hub-reauth-button"
              >
                {t('fbHub.reauthAction')}
              </Button>
            </Card>
          )}
          {channels.isLoading ? (
            <Spinner />
          ) : channels.error ? (
            <ErrorText>{errorMessage(channels.error)}</ErrorText>
          ) : (
            <div className="space-y-4">
              <ChannelBulkToolbar
                connectedCount={connectedCount}
                visibleCount={visibleChannels.length}
                isAdmin={isAdmin}
                search={channelSearch}
                onSearchChange={setChannelSearch}
                selecting={isSelecting}
                onToggleSelecting={() => {
                  setSelecting((prev) => !prev);
                  setSelectedIds(new Set());
                  setConfirming(null);
                  setBulkResult(null);
                }}
                selectedCount={selectedTargets.length}
                onSelectAllVisible={() =>
                  setSelectedIds((prev) => {
                    const next = new Set(prev);
                    for (const c of visibleChannels) next.add(c.id);
                    return next;
                  })
                }
                onClearSelection={() => setSelectedIds(new Set())}
                onRequestDisconnect={() => setBulkDialogOpen(true)}
                result={bulkResult}
                onDismissResult={() => setBulkResult(null)}
              />
              {connectedCount === 0 ? (
                <ConnectPlatformGrid enabled={enabled} isAdmin={isAdmin} oauthPending={start.isPending} onPick={handleGridPick} />
              ) : visibleChannels.length === 0 ? (
                <Card className="flex flex-col items-center gap-3 p-6 text-center" data-testid="channels-search-empty">
                  <p className="text-sm text-muted-foreground">{t('bulkDisconnect.noMatch')}</p>
                  <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" onClick={() => setChannelSearch('')}>
                    {t('bulkDisconnect.clearSearch')}
                  </Button>
                </Card>
              ) : (
                <>
                  {isAdmin && hasAvatarChannels && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-h-5 text-xs text-muted-foreground" role="status" aria-live="polite">
                        {avatarSyncNotice === 'queued'
                          ? t('syncAvatarsQueued')
                          : avatarSyncNotice === 'none'
                            ? t('syncAvatarsNone')
                            : null}
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="max-md:min-h-11"
                        disabled={syncAvatars.isPending}
                        onClick={() => {
                          setAvatarSyncNotice(null);
                          syncAvatars.mutate();
                        }}
                        data-testid="sync-channel-avatars-button"
                      >
                        {syncAvatars.isPending ? t('syncAvatarsPending') : t('syncAvatars')}
                      </Button>
                    </div>
                  )}
                  {syncAvatars.error && <ErrorText>{errorMessage(syncAvatars.error)}</ErrorText>}
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2" data-testid="connected-channels-list">
                    {visibleChannels.map((c, idx) => {
                const needsReconnect =
                  c.status !== 'active' || (c.expiresAt !== null && NO_RENEWAL.includes(c.provider) && Date.parse(c.expiresAt) - Date.now() < WARN_BEFORE_MS);
                const fbHasComments =
                  c.provider === 'facebook_page' &&
                  c.scopes.includes('pages_read_user_content') &&
                  c.scopes.includes('pages_manage_metadata') &&
                  c.scopes.includes('pages_messaging');
                const igHasComments =
                  c.provider === 'instagram' &&
                  c.scopes.includes('instagram_manage_comments') &&
                  c.scopes.includes('pages_manage_metadata') &&
                  c.scopes.includes('instagram_manage_messages');
                const thHasComments = c.provider === 'threads' && c.scopes.includes('threads_read_replies');
                const hasSettings = !isMessagingOnly(c.provider);

                return (
                  <Card key={c.id} className={cn('flex flex-col justify-between gap-3 p-4', idx >= 6 && '[content-visibility:auto] [contain-intrinsic-size:auto_12rem]')}>
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-3">
                          {isSelecting && <ChannelBulkCheckbox connectionId={c.id} displayName={c.displayName} checked={selectedIds.has(c.id)} onToggle={toggleSelectedChannel} />}
                          <ChannelAvatar name={c.displayName} provider={c.provider} avatarDataUrl={avatars.get(c.id)} size="md" />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-foreground">{c.displayName}</p>
                            <p className="truncate text-xs text-subtle-foreground">
                              {providerName(c.provider)} · {t('connectedAt', { when: f.dateTime(c.connectedAt) })}
                            </p>
                          </div>
                        </div>
                        <Badge variant={CHANNEL_TONE[c.status]} className="shrink-0">
                          {t(`channelStatus.${c.status}`)}
                        </Badge>
                      </div>

                      {c.status !== 'active' && <p className="text-xs text-warning">{t('reconnectHint')}</p>}
                      {c.status === 'active' && c.expiresAt && NO_RENEWAL.includes(c.provider) && (
                        <p className={Date.parse(c.expiresAt) - Date.now() < WARN_BEFORE_MS ? 'text-xs text-warning' : 'text-xs text-subtle-foreground'}>
                          {t(Date.parse(c.expiresAt) - Date.now() < WARN_BEFORE_MS ? 'expiresSoon' : 'expiresOn', { when: f.date(c.expiresAt) })}
                        </p>
                      )}
                      {(pausedOn.get(c.id) ?? 0) > 0 && (
                        <p className="text-xs text-warning">
                          {t('pausedPosts', { count: pausedOn.get(c.id) ?? 0 })}{' '}
                          <Link to="/$slug/social" params={{ slug }} className="text-link hover:underline">
                            {t('seePosts')}
                          </Link>
                        </p>
                      )}

                      {canReconnect(c) && needsReconnect && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="max-md:min-h-11"
                          disabled={start.isPending || fbHubConnect.isPending}
                          onClick={() => reconnect(c)}
                          data-testid={`channel-reconnect-${c.id}`}
                        >
                          {fbHubConnect.isPending && fbHubActiveId === c.externalAccountId ? t('fbHub.connecting') : t('reconnect')}
                        </Button>
                      )}
                      {c.provider === 'facebook_page' && c.status === 'active' && !fbHasComments && canReconnect(c) && (
                        <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={start.isPending || fbHubConnect.isPending} onClick={() => start.mutate({ provider: 'facebook_page', comments: true })}>
                          {t('enableFacebookComments')}
                        </Button>
                      )}
                      {c.provider === 'instagram' && c.status === 'active' && !igHasComments && canReconnect(c) && (
                        <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={start.isPending} onClick={() => start.mutate({ provider: 'instagram', comments: true })}>
                          {t('enableInstagramComments')}
                        </Button>
                      )}
                      {c.provider === 'threads' && c.status === 'active' && !thHasComments && canReconnect(c) && (
                        <Button variant="outline" size="sm" className="max-md:min-h-11" disabled={start.isPending} onClick={() => start.mutate({ provider: 'threads', comments: true })}>
                          {t('enableThreadsComments')}
                        </Button>
                      )}
                    </div>

                    {isAdmin && confirming === c.id ? (
                      <div className="border-t border-border pt-3">
                        <ChannelDisconnectConfirm connectionId={c.id} onDone={() => setConfirming(null)} onKeep={() => setConfirming(null)} />
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                        {hasSettings ? (
                          <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={() => setSettingsChannelId(c.id)}>
                            <ProjectIcon name="filters" className="size-3.5" />
                            <span>{t('channelSettings')}</span>
                          </Button>
                        ) : (
                          <span />
                        )}
                        {isAdmin && (
                          <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={() => setConfirming(c.id)}>
                            {t('disconnect')}
                          </Button>
                        )}
                      </div>
                    )}
                  </Card>
                );
                    })}
                  </div>
                  {isAdmin && fbHubAddablePages.length > 0 && (
                    <Card className="space-y-3 p-4" data-testid="fb-hub-discover-section">
                      <div>
                        <h2 className="text-sm font-semibold text-foreground">{t('fbHub.discoverTitle')}</h2>
                        <p className="text-xs text-subtle-foreground">{t('fbHub.discoverHint')}</p>
                      </div>
                      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                        {fbHubAddablePages.map((page: FacebookHubPageCandidate) => {
                          const isThisPending = fbHubConnect.isPending && fbHubActiveId === page.externalAccountId;
                          return (
                            <div
                              key={page.externalAccountId}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5"
                              data-testid={`fb-hub-page-${page.externalAccountId}`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <ChannelAvatar name={page.displayName} provider="facebook_page" size="sm" />
                                <div className="min-w-0">
                                  <p className="truncate text-sm font-medium text-foreground">{page.displayName}</p>
                                  <p className="truncate text-xs text-subtle-foreground">
                                    {t(page.hasCommentsScope ? 'fbHub.hasInbox' : 'fbHub.publishOnly')}
                                  </p>
                                </div>
                              </div>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="shrink-0 max-md:min-h-11"
                                disabled={fbHubConnect.isPending || start.isPending}
                                onClick={() =>
                                  fbHubConnect.mutate({
                                    slug,
                                    externalAccountId: page.externalAccountId,
                                    sourceConnectionId: page.sourceConnectionId,
                                    requireComments: page.hasCommentsScope,
                                    redirectOnNoHub: true,
                                  })
                                }
                                data-testid={`fb-hub-connect-${page.externalAccountId}`}
                              >
                                {isThisPending ? t('fbHub.connecting') : t('fbHub.connect')}
                              </Button>
                            </div>
                          );
                        })}
                      </div>
                    </Card>
                  )}
                </>
              )}
            </div>
          )}
        </TabsContent>

        {/* Keep mounted so half-typed settings persist across tabs and SSR tests see Inbox settings link. */}
        <TabsContent value="settings" keepMounted className="space-y-6">
          <section className="space-y-2.5">
            <h2 className="text-xs font-semibold text-muted-foreground">{t('settingsGroups.brand')}</h2>
            <DisclosureCard title={t('voice.orgTitle')} summary={t('voice.orgHint')} keepMounted>
              {!voices.isLoading && <VoiceEditor key={orgVoice?.updatedAt ?? 'none'} connectionId={null} voice={orgVoice} canEdit={isAdmin} />}
            </DisclosureCard>
            <DisclosureCard title={t('watermark.title')} summary={t('watermark.hint')} keepMounted>
              <WatermarkCard canEdit={isAdmin} />
            </DisclosureCard>
            <DisclosureCard title={t('reportBranding.title')} summary={t('reportBranding.hint')} keepMounted>
              <ReportBrandingCard canEdit={isAdmin} />
            </DisclosureCard>
            <DisclosureCard title={t('occasions.settings.title')} summary={t(aiOn ? 'occasions.settings.hint' : 'occasions.settings.hintNoAi')} keepMounted>
              <OccasionsCard canEdit={isAdmin} />
            </DisclosureCard>
          </section>

          <section className="space-y-2.5">
            <h2 className="text-xs font-semibold text-muted-foreground">{t('settingsGroups.safety')}</h2>
            <DisclosureCard title={t('publishHold.title')} summary={t('settingsHints.publishHold')} keepMounted>
              <PublishHoldCard key={slug} />
            </DisclosureCard>
            <DisclosureCard title={t('bannedWords.title')} summary={t('settingsHints.bannedWords')} keepMounted>
              <BannedWordsCard channels={publishing.filter((c) => c.status !== 'revoked')} canEdit={isAdmin} />
            </DisclosureCard>
            <DisclosureCard title={t('reviewChecklist.title')} summary={t('settingsHints.reviewChecklist')} keepMounted>
              <ReviewChecklistCard channels={publishing.filter((c) => c.status !== 'revoked')} canEdit={isAdmin} />
            </DisclosureCard>
            <DisclosureCard title={t('chatAlert.title')} summary={t('chatAlert.hint')} keepMounted>
              <ChatAlertCard canEdit={isAdmin} />
            </DisclosureCard>
          </section>

          <section className="space-y-2.5">
            <h2 className="text-xs font-semibold text-muted-foreground">{t('settingsGroups.access')}</h2>
            <Card className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between" data-testid="channels-inbox-settings-card">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">{t('inboxSettingsCard.title')}</p>
                <p className="text-xs text-subtle-foreground">{t(aiOn ? 'inboxSettingsCard.hint' : 'inboxSettingsCard.hintNoAi')}</p>
              </div>
              <Link
                to="/$slug/social/inbox"
                params={{ slug }}
                search={{ settings: true }}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'shrink-0 max-md:min-h-11')}
                data-testid="channels-inbox-settings-link"
              >
                {t('inboxSettingsCard.link')}
              </Link>
            </Card>
            <DisclosureCard title={t('webChat.title')} summary={t('webChat.hint')} keepMounted>
              <WebChatWidgetCard canEdit={isAdmin} embedded />
            </DisclosureCard>
            {channels.data && (
              <DisclosureCard title={t('channelAccess.title')} summary={t('settingsHints.channelAccess')} keepMounted>
                <ChannelAccessCard channels={channels.data} canEdit={isAdmin} />
              </DisclosureCard>
            )}
            {channels.data && (
              <DisclosureCard title={t('planReview.title')} summary={t('settingsHints.planReview')} keepMounted>
                <PlanReviewCard channels={channels.data} canManage={isAdmin} />
              </DisclosureCard>
            )}
            <DisclosureCard title={t('calendarFeed.title')} summary={t('settingsHints.calendarFeed')} keepMounted>
              <CalendarFeedCard canManage={isAdmin} />
            </DisclosureCard>
            <DisclosureCard title={t('apiKeys.title')} summary={t('settingsHints.apiKeys')} keepMounted>
              <SocialApiKeysCard canManage={isAdmin} />
            </DisclosureCard>
            <DisclosureCard title={t('share.cardTitle')} summary={t('settingsHints.share')} keepMounted>
              <ShareCard />
            </DisclosureCard>
            {channels.data && (
              <DisclosureCard title={t('channelSets.title')} summary={t('settingsHints.channelSets')} keepMounted>
                <ChannelSetsCard channels={publishing.filter((c) => c.status !== 'revoked')} canEdit={isAdmin} />
              </DisclosureCard>
            )}
          </section>
        </TabsContent>
      </Tabs>

      {/* Slide-over drawer for per-channel settings: opened only on clicking Settings, never pinned on screen. */}
      <Sheet open={settingsChannel !== null} onOpenChange={(nextOpen) => !nextOpen && setSettingsChannelId(null)}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="channel-settings-sheet">
          {settingsChannel && (
            <>
              <SheetHeader>
                <div className="flex items-center gap-3">
                  <ChannelAvatar name={settingsChannel.displayName} provider={settingsChannel.provider} avatarDataUrl={avatars.get(settingsChannel.id)} size="md" />
                  <div className="min-w-0">
                    <SheetTitle className="truncate">{settingsChannel.displayName}</SheetTitle>
                    <SheetDescription>{t('channelSettingsDesc')}</SheetDescription>
                  </div>
                </div>
              </SheetHeader>
              <SheetBody className="space-y-5">
                {settingsChannel.provider === 'telegram' && (settingsChannel.status === 'active' || settingsChannel.chatState !== 'off') && settingsChannel.status !== 'revoked' && (
                  <TelegramChats channel={settingsChannel} canEdit={isAdmin} active={settingsChannel.status === 'active'} />
                )}
                {settingsChannel.provider === 'youtube' && settingsChannel.status === 'active' && (
                  <YoutubeCommentsPanel
                    connectionId={settingsChannel.id}
                    isAdmin={isAdmin}
                    onReconnect={canReconnect(settingsChannel) && !start.isPending ? () => start.mutate({ provider: 'youtube' }) : undefined}
                  />
                )}
                <ReviewPolicy
                  channel={settingsChannel}
                  required={policies.get(settingsChannel.id) ?? 1}
                  reminders={reminders.get(settingsChannel.id) ?? true}
                  shortLinks={shortLinks.get(settingsChannel.id) ?? false}
                  fourEyes={fourEyes.get(settingsChannel.id) ?? false}
                  clientApproval={clientApproval.get(settingsChannel.id) ?? false}
                  canEdit={isAdmin}
                  canOwn={role === 'owner'}
                  loading={policyRows.isLoading}
                />
                <div className="border-t border-border pt-4">
                  {!policyRows.isLoading && (
                    <SignatureEditor
                      key={signatures.get(settingsChannel.id) ?? 'none'}
                      connectionId={settingsChannel.id}
                      revoked={settingsChannel.status === 'revoked'}
                      signature={signatures.get(settingsChannel.id) ?? null}
                      canEdit={isAdmin}
                    />
                  )}
                </div>
                <div className="border-t border-border pt-4">
                  <p className="mb-2 text-sm font-medium text-muted-foreground">{t('voice.channelTitle')}</p>
                  {!voices.isLoading && (
                    <VoiceEditor
                      key={channelVoice.get(settingsChannel.id)?.updatedAt ?? 'none'}
                      connectionId={settingsChannel.id}
                      voice={channelVoice.get(settingsChannel.id)}
                      canEdit={isAdmin}
                      inherited={orgVoice !== undefined}
                    />
                  )}
                </div>
                <div className="border-t border-border pt-4">
                  <p className="mb-2 text-sm font-medium text-muted-foreground">{t('queueTitle')}</p>
                  <QueueEditor
                    channel={settingsChannel}
                    canEdit={isAdmin}
                    copyTargets={publishing.filter((x) => x.id !== settingsChannel.id && x.status !== 'revoked')}
                  />
                </div>
              </SheetBody>
            </>
          )}
        </SheetContent>
      </Sheet>

      <SocialConnectDialog
        open={connectOpen}
        onOpenChange={(nextOpen) => {
          setConnectOpen(nextOpen);
          if (!nextOpen) setFbHubNotice(null);
        }}
        initialPlatform={connectPlatform}
        prefill={connectPrefill}
        enabled={enabled}
        oauthPending={start.isPending}
        oauthError={start.error}
        onStartOAuth={(provider, comments) => start.mutate({ provider, ...(comments ? { comments: true } : {}) })}
        fbHubPages={fbHubPages.data}
        fbHubPending={fbHubConnect.isPending}
        fbHubActiveId={fbHubActiveId}
        fbHubNotice={fbHubNotice}
        fbHubError={fbHubConnect.error}
        onFbHubConnect={(page, requireComments) =>
          fbHubConnect.mutate({
            slug,
            externalAccountId: page.externalAccountId,
            sourceConnectionId: page.sourceConnectionId,
            requireComments,
            redirectOnNoHub: true,
          })
        }
      />

      <ChannelBulkDisconnectDialog
        open={bulkDialogOpen}
        targets={selectedTargets}
        onOpenChange={setBulkDialogOpen}
        onComplete={(result) => {
          setBulkResult(result);
          setSelectedIds((prev) => {
            const next = new Set(prev);
            for (const item of result.disconnected) next.delete(item.id);
            return next;
          });
          if ((result.skippedTelegram.length === 0 && result.failed.length === 0) || connectedCount - result.disconnected.length <= 1) {
            setSelecting(false);
          }
        }}
      />
    </>
  );
}
