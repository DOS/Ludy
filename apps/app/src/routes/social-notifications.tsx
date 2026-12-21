// In-app notifications (#637): the viewer's own, newest first. Opening one marks it read and goes to its post (or to
// the channels page for an expired channel, or a new post for a channel whose queue runs low); the settings turn kinds
// off for this member only, and browser push (#1238, now the kernel's shared setting) goes on or off for this device.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { cn } from '@ludy/ui/lib/utils';
import { Empty, ErrorText, LoadError, PageCanvas, PageHeader, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { providerName } from '../lib/social.ts';
import { DIGEST_KIND, NOTIFICATION_KINDS, notificationTarget, type NotificationKind } from '../lib/social-notifications.ts';
import { PushSetting } from '../components/push-setting.tsx';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';

export type NotificationItem = Awaited<ReturnType<typeof client.social.notifications.list>>['items'][number];

// The viewer's notifications; between stream hints they are read again every minute.
export function useNotifications(enabled = true) {
  const live = useStreamLive();
  return useQuery({ ...orpc.social.notifications.list.queryOptions({ input: {} }), enabled, refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS) });
}

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.social.notifications.list.key() });

function useLine() {
  const t = useTranslations('social.notifications');
  const f = useFormat();
  return (n: NotificationItem): string => {
    const actor = n.actorName ?? t('someone');
    const provider = n.detail.provider ? providerName(n.detail.provider) : '';
    switch (n.kind) {
      case 'decided': {
        const d = n.detail.decision;
        return t(d === 'approved' ? 'text.approved' : d === 'rejected' ? 'text.rejected' : 'text.changes_requested', { actor });
      }
      case 'client_answer': {
        const v = n.detail.verdict;
        return t(v === 'approved' ? 'text.client_approved' : v === 'changes_requested' ? 'text.client_changes_requested' : 'text.client_comment', { name: n.detail.name ?? '' });
      }
      // A planned takedown that did not happen (#861).
      case 'failed':
        if (n.detail.late && n.detail.count) return t('text.failed_late', { count: Number(n.detail.count) });
        return t(n.detail.removal === 'scheduled' ? 'text.remove_failed' : 'text.failed', { provider });
      case 'needs_attention':
        return t(`text.${n.kind}`, { provider });
      case 'channel_expired':
        return t('text.channel_expired', { channel: n.channel ?? provider });
      case 'feed_paused':
        return t('text.feed_paused', { feed: n.detail.feed ?? '' });
      case 'review_reminder':
        return t(n.detail.stage === 'due' ? 'text.reminder_due' : 'text.reminder_waiting');
      // A channel's queue running low (#1079).
      case 'queue_low':
        return t('text.queue_low', { channel: n.channel ?? t('aChannel'), days: Number(n.detail.days ?? 0), filled: n.detail.filled ?? '0', posting: n.detail.posting ?? '0' });
      // A post doing much better than usual (#1132), with its reach when the channel reports it.
      case 'post_outperforming': {
        const values = { channel: n.channel ?? (provider || t('aChannel')), ratio: Number(n.detail.ratio ?? 0) };
        // Reach only when it is at least the usual (#1132).
        return Number(n.detail.reach ?? 0) >= 1 ? t('text.post_outperforming_reach', { ...values, reach: Number(n.detail.reach) }) : t('text.post_outperforming', values);
      }
      // The org's publishing held or released (#946).
      case 'publishing_hold': {
        if (n.detail.state !== 'released') return t('text.publishing_held', { actor, reason: n.detail.reason ?? '' });
        const count = Number(n.detail.heldTooLong ?? 0);
        return count > 0 ? t('text.publishing_released_stale', { actor, count }) : t('text.publishing_released', { actor });
      }
      // A bulk assignment (#1062): one item for all its posts.
      case 'assigned':
        return n.detail.count ? t('text.assigned_many', { actor, count: Number(n.detail.count) }) : t('text.assigned', { actor });
      // An assigned post's due date a day away, or passed (#1359).
      case 'assignment_due':
        return t(n.detail.stage === 'overdue' ? 'text.assignment_overdue' : 'text.assignment_due_soon', { due: f.dateTime(n.detail.due ?? null) });
      // Urgent complaint or negative spike from BYO social listening (#9894).
      case 'listening_urgent':
        return n.detail.spiked === '1' && n.detail.count
          ? t('text.listening_urgent_spike', { count: Number(n.detail.count), source: n.detail.source ?? '' })
          : t('text.listening_urgent', { source: n.detail.source ?? '' });
      // A mail only (#1104); never an item of the list.
      case 'weekly_digest':
        return t('digest');
      default:
        return t(`text.${n.kind}`, { actor });
    }
  };
}

// The three updates worth having on for anyone who posts: a post to review, a post that failed, a client's answer.
const USEFUL_KINDS: readonly (typeof NOTIFICATION_KINDS)[number][] = ['review_requested', 'failed', 'client_answer'];

function Settings({ muted, mailOff }: { muted: readonly NotificationKind[]; mailOff: boolean }) {
  const t = useTranslations('social.notifications');
  const mute = useMutation({
    mutationFn: (v: { kind: NotificationKind; muted: boolean }) => client.social.notifications.mute(v),
    onSettled: refresh,
  });
  const mail = useMutation({ mutationFn: (enabled: boolean) => client.social.notifications.mail({ enabled }), onSettled: refresh });
  const mailOn = mail.isPending && mail.variables !== undefined ? mail.variables : !mailOff;
  const digestOn = mute.isPending && mute.variables?.kind === DIGEST_KIND ? !mute.variables.muted : !muted.includes(DIGEST_KIND);
  const kindBox = (kind: (typeof NOTIFICATION_KINDS)[number]) => {
    const on = mute.isPending && mute.variables?.kind === kind ? !mute.variables.muted : !muted.includes(kind);
    return (
      <label key={kind} className="flex items-center gap-2 text-sm text-muted-foreground">
        <Checkbox checked={on} disabled={mute.isPending} onCheckedChange={(checked) => mute.mutate({ kind, muted: checked !== true })} />
        {t(`kinds.${kind}`)}
      </label>
    );
  };
  // The few that matter to everyone come first (#3658); the rest, and the mail and the phone, are one fold further.
  const useful = NOTIFICATION_KINDS.filter((k) => USEFUL_KINDS.includes(k));
  const others = NOTIFICATION_KINDS.filter((k) => !USEFUL_KINDS.includes(k));
  return (
    <DisclosureCard title={t('settings')} summary={t('settingsHint')} data-testid="notification-settings">
      <div className="space-y-3">
        <div className="grid gap-2 sm:grid-cols-2">{useful.map(kindBox)}</div>
        <DisclosureCard title={t('moreKinds')}>
          <div className="grid gap-2 sm:grid-cols-2">{others.map(kindBox)}</div>
        </DisclosureCard>
        <label className="flex items-start gap-2 border-t pt-3 text-sm text-muted-foreground">
          <Checkbox checked={mailOn} disabled={mail.isPending} onCheckedChange={(checked) => mail.mutate(checked === true)} />
          <span>
            <span className="block text-foreground">{t('mail')}</span>
            <span className="block text-xs text-subtle-foreground">{t('mailHint')}</span>
          </span>
        </label>
        {/* The weekly digest (#1104): a mail, so it needs the mail switch on too. */}
        <label className="flex items-start gap-2 text-sm text-muted-foreground">
          <Checkbox checked={mailOn && digestOn} disabled={mute.isPending || !mailOn} onCheckedChange={(checked) => mute.mutate({ kind: DIGEST_KIND, muted: checked !== true })} />
          <span>
            <span className="block text-foreground">{t('digest')}</span>
            <span className="block text-xs text-subtle-foreground">{mailOn ? t('digestHint') : t('digestMailOff')}</span>
          </span>
        </label>
        {(mute.error ?? mail.error) && <ErrorText>{errorMessage(mute.error ?? mail.error)}</ErrorText>}
        <PushSetting />
      </div>
    </DisclosureCard>
  );
}

export function SocialNotificationsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social.notifications');
  const f = useFormat();
  const navigate = useNavigate();
  const line = useLine();
  const list = useNotifications();
  const read = useMutation({
    mutationFn: (input: { ids: string[] } | { all: true }) => client.social.notifications.read(input),
    onSettled: refresh,
  });
  const open = (n: NotificationItem) => {
    if (!n.read) read.mutate({ ids: [n.id] });
    const target = notificationTarget(n);
    if (target?.to === 'post') void navigate({ to: '/$slug/social/$id', params: { slug, id: target.postId } });
    else if (target?.to === 'channels') void navigate({ to: '/$slug/social/channels', params: { slug } });
    else if (target?.to === 'feeds') void navigate({ to: '/$slug/social/feeds', params: { slug } });
    else if (target?.to === 'listening') void navigate({ to: '/$slug/social/listening', params: { slug }, search: { sentiment: 'urgent_complaint' } });
    else if (target?.to === 'compose') void navigate({ to: '/$slug/social/new', params: { slug }, search: { channel: target.channelId } });
    else if (target?.to === 'mine') void navigate({ to: '/$slug/social', params: { slug }, search: { assignee: 'me' } });
    else if (target?.to === 'attention') void navigate({ to: '/$slug/social', params: { slug }, search: { tab: 'attention' } });
  };
  const items = list.data?.items ?? [];
  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={!list.data?.unread || read.isPending} onClick={() => read.mutate({ all: true })}>
              {t('readAll')}
            </Button>
            <Link to="/$slug/social" params={{ slug }} className="inline-flex h-9 items-center px-2.5 text-sm text-muted-foreground hover:text-foreground">
              {t('back')}
            </Link>
          </div>
        }
      />
      {list.isLoading ? (
        <Spinner />
      ) : list.error ? (
        <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
      ) : items.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <Card className="block divide-y p-0">
          {items.map((n) => (
            <button
              key={n.id}
              type="button"
              data-testid="social-notification-row"
              onClick={() => open(n)}
              className={cn(
                'flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset focus-visible:outline-none',
                !n.read && 'bg-primary/5',
              )}
            >
              <span className={cn('mt-1.5 size-2 shrink-0 rounded-full', n.read ? 'bg-transparent' : 'bg-primary')} aria-hidden />
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className={cn('block text-sm', n.read ? 'text-muted-foreground' : 'font-medium text-foreground')}>
                  {line(n)}
                  {!n.read && <span className="sr-only"> ({t('unread')})</span>}
                </span>
                {n.postText && <span className="block truncate text-xs text-subtle-foreground">{n.postText}</span>}
                <span className="block text-xs text-subtle-foreground">{f.dateTime(n.createdAt)}</span>
              </span>
            </button>
          ))}
        </Card>
      )}
      {read.error && <ErrorText>{errorMessage(read.error)}</ErrorText>}
      {list.data && <Settings muted={list.data.muted} mailOff={list.data.mailOff} />}
    </PageCanvas>
  );
}
