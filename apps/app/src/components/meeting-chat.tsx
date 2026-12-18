// SPDX-License-Identifier: AGPL-3.0-only
// Approved minutes posted to a Slack or Microsoft Teams channel (Meetings B4, #3168). Two parts:
//   MinutesChannelsCard  on the Meetings tab, for an owner or admin: paste the webhook address of a Slack channel or a Teams group, with a name. The address is shown only while it is pasted and is never
//                        shown again; the list says the name, the kind and the host.
//   MeetingChatPost      on a meeting's published result, for its recorder: "Gửi vào Slack / Teams" opens the exact message (the title, the summary, the decisions and the action items, nothing else), the
//                        channels, and says everyone in the channel will read it even if they cannot open the meeting. The recorder picks a channel and presses "Gửi"; a repeat needs a tick; nothing is sent
//                        without that click, and the post is sent by the worker's job a moment later (the dialog then shows how it stands). No AI part: the text is the published minutes, formatted by code.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { CHAT_LABEL_MAX, CHAT_URL_MAX, MEETING_CHAT_KINDS, chatMessageText, type ChatPosted, type ChatPreview, type MeetingChatKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  copyDeliveryText,
  countChatChannelsByKind,
  filterChatChannels,
  formatChatMessageCopy,
  reconcileSelectedChannelId,
  type ChatChannelKindFilter,
} from '../lib/meeting-delivery-workbench.ts';
import { toast } from '../lib/toast.ts';

// A preview is read fresh each time the dialog opens: the facts key must be the published result's now.
const FRESH = { staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false } as const;
const COPY_FEEDBACK_MS = 4000;

// ---------------------------------------------------------------------------
// The org's channels (owner and admin)
// ---------------------------------------------------------------------------
export function MinutesChannelsCard() {
  const t = useTranslations('meetings.chat');
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const canEdit = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const list = useQuery({ ...orpc.meetings.chat.channels.queryOptions({ input: {} }), enabled: canEdit });
  const [kind, setKind] = useState<MeetingChatKind>('slack');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');
  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.meetings.chat.key() });
  const save = useMutation({
    mutationFn: () => orpc.meetings.chat.saveChannel.call({ kind, label: label.trim(), url: url.trim() }),
    onSuccess: async () => {
      // The address leaves the form the moment it is saved.
      setUrl('');
      setLabel('');
      toast(t('saved'), 'success');
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => orpc.meetings.chat.removeChannel.call({ id }),
    onSuccess: async () => {
      toast(t('removed'), 'success');
      await refresh();
    },
  });

  if (!canEdit) return null;
  const channels = list.data?.channels ?? [];
  return (
    <Card data-testid="minutes-channels">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>{t('cardTitle')}</CardTitle>
        <CardDescription>{t('cardHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {list.isSuccess && channels.length === 0 && <p className="text-xs text-muted-foreground">{t('empty')}</p>}
        <ul className="space-y-2" data-testid="minutes-channel-list">
          {channels.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant="outline">{t(`kind.${c.kind}`)}</Badge>
              <span>{c.label}</span>
              <span className="text-xs text-muted-foreground">{c.host}</span>
              <ConfirmDialog
                render={<Button variant="ghost" size="sm" className="ml-auto max-md:min-h-11" loading={remove.isPending && remove.variables === c.id} />}
                destructive
                title={t('removeTitle')}
                description={t('removeConfirm', { label: c.label })}
                confirm={t('remove')}
                onConfirm={() => remove.mutate(c.id)}
              >
                {t('remove')}
              </ConfirmDialog>
            </li>
          ))}
        </ul>
        {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}

        <form
          className="space-y-3 border-t pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="chat-kind">{t('kindLabel')}</Label>
            <NativeSelect id="chat-kind" className="max-md:min-h-11" value={kind} onChange={(e) => setKind(e.target.value as MeetingChatKind)}>
              {MEETING_CHAT_KINDS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`kind.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="chat-label">{t('nameLabel')}</Label>
            <Input id="chat-label" className="max-md:min-h-11" value={label} maxLength={CHAT_LABEL_MAX} placeholder={t('namePlaceholder')} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="chat-url">{t('urlLabel')}</Label>
            <Input id="chat-url" className="max-md:min-h-11" value={url} maxLength={CHAT_URL_MAX} autoComplete="off" spellCheck={false} onChange={(e) => setUrl(e.target.value)} />
            <p className="text-xs text-muted-foreground">{kind === 'slack' ? t('urlHintSlack') : t('urlHintTeams')}</p>
            <p className="text-xs text-muted-foreground">{t('urlOnce')}</p>
          </div>
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          <Button type="submit" className="max-md:min-h-11" loading={save.isPending} disabled={label.trim() === '' || url.trim() === ''}>
            {t('save')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The recorder's post
// ---------------------------------------------------------------------------
type Picked = { id: string; label: string; kind: MeetingChatKind };

export function MeetingChatPost({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.chat');
  const common = useTranslations('common');
  const scopeRef = useRef(meetingId);
  const [open, setOpen] = useState(false);
  const [outcome, setOutcome] = useState<Picked | null>(null);

  useEffect(() => {
    if (scopeRef.current === meetingId) return;
    scopeRef.current = meetingId;
    setOpen(false);
    setOutcome(null);
  }, [meetingId]);

  const sameMeeting = scopeRef.current === meetingId;
  const activeOpen = sameMeeting && open;
  const activeOutcome = sameMeeting ? outcome : null;

  return (
    <div className="space-y-1" data-testid="meeting-chat">
      <Dialog
        open={activeOpen}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) setOutcome(null);
        }}
      >
        <DialogTrigger render={<Button size="sm" variant="outline" className="max-md:min-h-11" />}>{t('open')}</DialogTrigger>
        <DialogContent closeLabel={common('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('desc')}</DialogDescription>
          </DialogHeader>
          {activeOpen && (
            <ChatBody
              key={meetingId}
              meetingId={meetingId}
              onDone={(channel) => {
                // The post is queued: the dialog closes and the line below follows it until the worker's job has settled it.
                if (scopeRef.current !== meetingId) return;
                setOutcome(channel);
                setOpen(false);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      {activeOutcome && <PostOutcome key={`${meetingId}:${activeOutcome.id}`} meetingId={meetingId} channel={activeOutcome} />}
    </div>
  );
}

const RESULT_KEY = { sent: 'result.sent', failed: 'result.failed', dropped: 'result.failed', ambiguous: 'result.ambiguous', queued: 'result.queued' } as const;

// How the post stands, asked every few seconds while it is queued (the sweep hands it to the job within a minute).
export function PostOutcome({ meetingId, channel }: { meetingId: string; channel: Picked }) {
  const t = useTranslations('meetings.chat');
  const status = useQuery({
    ...orpc.meetings.chat.status.queryOptions({ input: { meetingId, channelId: channel.id } }),
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.state === 'queued' ? 3000 : false),
  });
  const s = status.data;
  if (!s || s.state === 'none') return null;
  const key = s.state === 'sent' && channel.kind === 'teams' ? 'result.sentTeams' : RESULT_KEY[s.state];
  return (
    <div className="space-y-1" role="status" data-testid="chat-outcome">
      <p className={s.state === 'sent' || s.state === 'queued' ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{t(key, { label: channel.label })}</p>
      {s.code && s.state !== 'sent' && <p className="text-xs text-muted-foreground">{codeText(t, s.code)}</p>}
    </div>
  );
}

const RESULT_CODES = [
  'CHANNEL_ADDRESS_INVALID',
  'CHANNEL_ADDRESS_UNREADABLE',
  'CHANNEL_UNREACHABLE',
  'CHANNEL_GONE',
  'CHANNEL_REFUSED',
  'CHANNEL_REJECTED',
  'CHANNEL_REDIRECTED',
  'CHANNEL_RATE_LIMITED',
  'CHANNEL_TIMEOUT',
  'CHANNEL_NO_ANSWER',
  'CHANNEL_SERVER_ERROR',
  'CHANNEL_MESSAGE_TOO_LARGE',
  'CHANNEL_NOT_STANDING',
  'POST_DROPPED',
  'POST_EXPIRED',
] as const;
type ResultCode = (typeof RESULT_CODES)[number];
const isResultCode = (code: string): code is ResultCode => (RESULT_CODES as readonly string[]).includes(code);

// The codes the adapter and the worker can leave; anything else is shown by its code alone.
function codeText(t: (key: `result.code.${ResultCode}`) => string, code: string): string {
  return isResultCode(code) ? t(`result.code.${code}`) : code;
}

function ChatBody({ meetingId, onDone }: { meetingId: string; onDone: (channel: Picked) => void }) {
  const preview = useQuery({ ...orpc.meetings.chat.preview.queryOptions({ input: { meetingId } }), ...FRESH });
  if (preview.isPending) return null;
  if (preview.error) return <ErrorText>{errorMessage(preview.error)}</ErrorText>;
  return <ChatForm key={preview.data.factsKey} preview={preview.data} onDone={onDone} onReload={() => void preview.refetch()} />;
}

interface ChatPostVars {
  reqMeetingId: string;
  reqChannel: Picked;
  reqFactsKey: string;
  reqRepeat: boolean;
  reqEpoch: number;
}

export function ChatForm({ preview, onDone, onReload }: { preview: ChatPreview; onDone: (channel: Picked) => void; onReload?: () => void }) {
  const t = useTranslations('meetings.chat');
  const searchInputId = useId();
  const radioGroupName = useId();
  const scopeRef = useRef(preview.meetingId);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const [epoch, setEpoch] = useState(0);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [channelId, setChannelId] = useState<string | null>(reconcileSelectedChannelId(null, preview.channels));
  const [repeat, setRepeat] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<ChatChannelKindFilter>('all');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');

  const post = useMutation({
    mutationFn: (vars: ChatPostVars) =>
      orpc.meetings.chat.post.call({
        meetingId: vars.reqMeetingId,
        channelId: vars.reqChannel.id,
        factsKey: vars.reqFactsKey,
        confirmRepeat: vars.reqRepeat,
      }),
    onSuccess: (_queued: ChatPosted, vars) => {
      if (!mountedRef.current || scopeRef.current !== vars.reqMeetingId || epochRef.current !== vars.reqEpoch) {
        return;
      }
      onDone(vars.reqChannel);
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (scopeRef.current === preview.meetingId) return;
    scopeRef.current = preview.meetingId;
    epochRef.current += 1;
    setEpoch(epochRef.current);
    setChannelId(reconcileSelectedChannelId(null, preview.channels));
    setRepeat(false);
    setSearchQuery('');
    setKindFilter('all');
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
    post.reset();
  }, [preview.meetingId, preview.channels, post.reset]);

  const sameMeeting = scopeRef.current === preview.meetingId;
  const reconciledChannelId = reconcileSelectedChannelId(sameMeeting ? channelId : null, preview.channels);

  useEffect(() => {
    if (!sameMeeting) return;
    if (reconciledChannelId !== channelId) {
      setChannelId(reconciledChannelId);
      setRepeat(false);
      post.reset();
    }
  }, [sameMeeting, reconciledChannelId, channelId, post.reset]);

  const activeRepeat = sameMeeting && repeat;
  const activeSearchQuery = sameMeeting ? searchQuery : '';
  const activeKindFilter: ChatChannelKindFilter = sameMeeting ? kindFilter : 'all';
  const activeCopyState = sameMeeting ? copyState : 'idle';
  const showFilters = preview.channels.length > 3;
  const kindCounts = countChatChannelsByKind(preview.channels);
  const visibleChannels = showFilters ? filterChatChannels(preview.channels, activeKindFilter, activeSearchQuery) : preview.channels;
  const channel = visibleChannels.find((c) => c.id === reconciledChannelId) ?? null;

  // The link is the one the server will write (the preview returns it): only people who can view the meeting get past the sign-in and the meeting's own readers rule.
  const link = preview.link;
  const postMatches =
    sameMeeting &&
    post.variables?.reqMeetingId === preview.meetingId &&
    post.variables?.reqEpoch === epoch;
  const postPending = postMatches && post.isPending;
  const postError = postMatches ? post.error : null;
  const needsTick = channel !== null && channel.needsTick;
  const code = (postError as { code?: string } | null)?.code;
  const askTick = needsTick || code === 'CHAT_ALREADY_POSTED';
  const blocked = channel === null || preview.tooLong || preview.postsLeft === 0 || channel.last === 'busy' || (askTick && !activeRepeat);

  const submitPost = () => {
    if (blocked || postPending || !channel) return;
    const nextEpoch = epochRef.current + 1;
    epochRef.current = nextEpoch;
    setEpoch(nextEpoch);
    post.mutate({
      reqMeetingId: preview.meetingId,
      reqChannel: { id: channel.id, label: channel.label, kind: channel.kind },
      reqFactsKey: preview.factsKey,
      reqRepeat: activeRepeat,
      reqEpoch: nextEpoch,
    });
  };

  const handleCopyMessage = () => {
    const text = formatChatMessageCopy(preview.message, link);
    const seq = ++copySeqRef.current;
    const reqMeetingId = preview.meetingId;
    const settle = (ok: boolean) => {
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqMeetingId) return;
      setCopyState(ok ? 'copied' : 'failed');
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current && copySeqRef.current === seq && scopeRef.current === reqMeetingId) {
          setCopyState('idle');
        }
      }, COPY_FEEDBACK_MS);
    };
    void copyDeliveryText(text).then(settle, () => settle(false));
  };

  return (
    <div
      className="space-y-4"
      data-testid="chat-form"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || e.repeat) return;
          e.preventDefault();
          submitPost();
        }
      }}
    >
      <section className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-medium text-muted-foreground">{t('messageTitle')}</h3>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            onClick={handleCopyMessage}
            data-testid="chat-copy"
          >
            {t('workbench.copy')}
          </Button>
        </div>
        <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="chat-copy-status">
          {activeCopyState === 'copied' && t('workbench.copied')}
          {activeCopyState === 'failed' && t('workbench.copyFailed')}
        </div>
        <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md border bg-muted/30 p-3 font-sans text-sm" data-testid="chat-message">
          {chatMessageText(preview.message, link)}
        </pre>
        <p className="text-xs text-muted-foreground">{t('linkNote')}</p>
      </section>

      <section className="space-y-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t('pickChannel')}</h3>
        {preview.channels.length === 0 && <p className="text-xs text-muted-foreground">{t('noChannels')}</p>}
        {showFilters && (
          <div className="space-y-2" data-testid="chat-channel-controls">
            <Input
              id={searchInputId}
              type="search"
              value={activeSearchQuery}
              aria-label={t('workbench.searchLabel')}
              placeholder={t('workbench.searchPlaceholder')}
              className="max-md:min-h-11"
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="chat-channel-search"
            />
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')} data-testid="chat-channel-filters">
              <Button
                type="button"
                size="sm"
                variant={activeKindFilter === 'all' ? 'default' : 'outline'}
                aria-pressed={activeKindFilter === 'all'}
                className="max-md:min-h-11"
                onClick={() => setKindFilter('all')}
                data-testid="chat-channel-filter-all"
              >
                {t('workbench.filterAll', { count: String(kindCounts.all) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={activeKindFilter === 'slack' ? 'default' : 'outline'}
                aria-pressed={activeKindFilter === 'slack'}
                className="max-md:min-h-11"
                onClick={() => setKindFilter('slack')}
                data-testid="chat-channel-filter-slack"
              >
                {t('workbench.filterSlack', { count: String(kindCounts.slack) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={activeKindFilter === 'teams' ? 'default' : 'outline'}
                aria-pressed={activeKindFilter === 'teams'}
                className="max-md:min-h-11"
                onClick={() => setKindFilter('teams')}
                data-testid="chat-channel-filter-teams"
              >
                {t('workbench.filterTeams', { count: String(kindCounts.teams) })}
              </Button>
            </div>
          </div>
        )}
        {showFilters && visibleChannels.length === 0 ? (
          <div className="space-y-2 rounded-md border border-dashed p-3 text-xs text-muted-foreground" data-testid="chat-channel-empty">
            <p>{t('workbench.filterEmpty')}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              onClick={() => {
                setSearchQuery('');
                setKindFilter('all');
              }}
              data-testid="chat-channel-reset"
            >
              {t('workbench.resetFilters')}
            </Button>
          </div>
        ) : (
          <ul className="space-y-1 text-sm" data-testid="chat-channels">
            {visibleChannels.map((c) => (
              <li key={c.id}>
                <label className="flex flex-wrap items-center gap-2 max-md:min-h-11">
                  <input
                    type="radio"
                    name={radioGroupName}
                    checked={reconciledChannelId === c.id}
                    disabled={postPending}
                    onChange={() => {
                      epochRef.current += 1;
                      setEpoch(epochRef.current);
                      setChannelId(c.id);
                      setRepeat(false);
                      post.reset();
                    }}
                  />
                  <Badge variant="outline">{t(`kind.${c.kind}`)}</Badge>
                  <span>{c.label}</span>
                  <span className="text-xs text-muted-foreground">{c.host}</span>
                  {c.last !== 'none' && <span className={c.last === 'failed' ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{t(`last.${c.last}`)}</span>}
                </label>
              </li>
            ))}
          </ul>
        )}
        {askTick && (
          <label className="flex items-center gap-2 text-xs max-md:min-h-11" data-testid="chat-repeat">
            <Checkbox checked={activeRepeat} onCheckedChange={(on) => setRepeat(on === true)} />
            {t('repeat')}
          </label>
        )}
      </section>

      <div className="space-y-2 border-t pt-3">
        <p className="text-xs font-medium text-destructive" data-testid="chat-warning">
          {t('warning')}
        </p>
        <p className="text-xs text-muted-foreground">{preview.postsLeft === 0 ? t('limitReached') : t('postsLeft', { count: String(preview.postsLeft) })}</p>
        {preview.tooLong && <ErrorText>{t('tooLong')}</ErrorText>}
        {postError && <ErrorText>{errorMessage(postError)}</ErrorText>}
        {code === 'STALE_CHAT' && onReload && (
          <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={onReload} data-testid="chat-reload">
            {t('reload')}
          </Button>
        )}
        <Button className="max-md:min-h-11" loading={postPending} disabled={blocked} onClick={submitPost} data-testid="chat-send">
          {t('send')}
        </Button>
      </div>
    </div>
  );
}
