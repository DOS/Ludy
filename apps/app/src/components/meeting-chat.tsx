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

// ---------------------------------------------------------------------------
// The org's channels (owner and admin)
// ---------------------------------------------------------------------------
interface SaveChannelVars {
  kind: MeetingChatKind;
  label: string;
  url: string;
  reqOrgScope: string | null;
  reqOrgEpoch: number;
  reqAttempt: number;
}

interface RemoveChannelVars {
  id: string;
  reqOrgScope: string | null;
  reqOrgEpoch: number;
  reqAttempt: number;
}

function isMeetingChatKind(value: string): value is MeetingChatKind {
  return (MEETING_CHAT_KINDS as readonly string[]).includes(value);
}

export function MinutesChannelsCard() {
  const t = useTranslations('meetings.chat');
  const formId = useId();
  const kindId = `${formId}-kind`;
  const labelId = `${formId}-label`;
  const urlId = `${formId}-url`;
  const urlHintId = `${formId}-url-hint`;
  const urlOnceId = `${formId}-url-once`;
  const saveErrorId = `${formId}-save-error`;

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const orgScope = orgQuery.data?.orgId ?? orgQuery.data?.slug ?? null;
  const canEdit = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const list = useQuery({ ...orpc.meetings.chat.channels.queryOptions({ input: {} }), enabled: canEdit });

  const mountedRef = useRef(true);
  const orgIdRef = useRef<string | null>(orgScope);
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const orgEpochRef = useRef(0);
  const [orgEpoch, setOrgEpoch] = useState(0);
  const saveLockRef = useRef(false);
  const saveAttemptRef = useRef(0);
  const removeLockRef = useRef(false);
  const removeAttemptRef = useRef(0);

  const [kind, setKind] = useState<MeetingChatKind>('slack');
  const [label, setLabel] = useState('');
  const [url, setUrl] = useState('');

  const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.meetings.chat.key() });
  const isCurrentOrg = (reqOrgScope: string | null, reqOrgEpoch: number) =>
    mountedRef.current && canEditRef.current && orgIdRef.current === reqOrgScope && orgEpochRef.current === reqOrgEpoch;

  const save = useMutation({
    mutationFn: (vars: SaveChannelVars) =>
      orpc.meetings.chat.saveChannel.call({ kind: vars.kind, label: vars.label, url: vars.url }),
    onSuccess: async (_saved, vars) => {
      if (!isCurrentOrg(vars.reqOrgScope, vars.reqOrgEpoch)) return;
      // The address leaves the form the moment it is saved.
      setUrl((cur) => (cur.trim() === vars.url ? '' : cur));
      setLabel((cur) => (cur.trim() === vars.label ? '' : cur));
      toast(t('saved'), 'success');
      await refresh();
    },
    onSettled: (_data, _error, vars) => {
      if (saveAttemptRef.current === vars.reqAttempt) {
        saveLockRef.current = false;
      }
    },
  });

  const remove = useMutation({
    mutationFn: (vars: RemoveChannelVars) => orpc.meetings.chat.removeChannel.call({ id: vars.id }),
    onSuccess: async (_removed, vars) => {
      if (!isCurrentOrg(vars.reqOrgScope, vars.reqOrgEpoch)) return;
      toast(t('removed'), 'success');
      await refresh();
    },
    onSettled: (_data, _error, vars) => {
      if (removeAttemptRef.current === vars.reqAttempt) {
        removeLockRef.current = false;
      }
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    setOrgEpoch(orgEpochRef.current);
    return () => {
      mountedRef.current = false;
      orgEpochRef.current += 1;
      saveAttemptRef.current += 1;
      removeAttemptRef.current += 1;
      saveLockRef.current = false;
      removeLockRef.current = false;
      setUrl('');
      setLabel('');
      setKind('slack');
      save.reset();
      remove.reset();
    };
  }, [save.reset, remove.reset]);

  useEffect(() => {
    if (orgIdRef.current === orgScope) return;
    orgIdRef.current = orgScope;
    orgEpochRef.current += 1;
    saveAttemptRef.current += 1;
    removeAttemptRef.current += 1;
    saveLockRef.current = false;
    removeLockRef.current = false;
    setOrgEpoch(orgEpochRef.current);
    setUrl('');
    setLabel('');
    setKind('slack');
    save.reset();
    remove.reset();
  }, [orgScope, save.reset, remove.reset]);

  useEffect(() => {
    if (canEdit) return;
    orgEpochRef.current += 1;
    saveAttemptRef.current += 1;
    removeAttemptRef.current += 1;
    saveLockRef.current = false;
    removeLockRef.current = false;
    setOrgEpoch(orgEpochRef.current);
    setUrl('');
    setLabel('');
    setKind('slack');
    save.reset();
    remove.reset();
  }, [canEdit, save.reset, remove.reset]);

  if (!canEdit) return null;
  const sameOrg = orgIdRef.current === orgScope;
  const activeKind: MeetingChatKind = sameOrg ? kind : 'slack';
  const activeLabel = sameOrg ? label : '';
  const activeUrl = sameOrg ? url : '';
  const saveMatches =
    sameOrg &&
    save.variables?.reqOrgScope === orgScope &&
    save.variables?.reqOrgEpoch === orgEpoch;
  const savePending = saveMatches && save.isPending;
  const saveError = saveMatches ? save.error : null;
  const removeMatches =
    sameOrg &&
    remove.variables?.reqOrgScope === orgScope &&
    remove.variables?.reqOrgEpoch === orgEpoch;
  const removePending = removeMatches && remove.isPending;
  const removeError = removeMatches ? remove.error : null;

  const submitSave = () => {
    if (!sameOrg || saveLockRef.current || savePending) return;
    const trimmedLabel = activeLabel.trim();
    const trimmedUrl = activeUrl.trim();
    if (trimmedLabel === '' || trimmedUrl === '') return;
    const reqAttempt = saveAttemptRef.current + 1;
    saveAttemptRef.current = reqAttempt;
    saveLockRef.current = true;
    save.mutate({
      kind: activeKind,
      label: trimmedLabel,
      url: trimmedUrl,
      reqOrgScope: orgScope,
      reqOrgEpoch: orgEpochRef.current,
      reqAttempt,
    });
  };

  const handleRemove = (id: string) => {
    if (!sameOrg || removeLockRef.current || removePending) return;
    const reqAttempt = removeAttemptRef.current + 1;
    removeAttemptRef.current = reqAttempt;
    removeLockRef.current = true;
    remove.mutate({
      id,
      reqOrgScope: orgScope,
      reqOrgEpoch: orgEpochRef.current,
      reqAttempt,
    });
  };

  const channels = list.data?.channels ?? [];
  return (
    <Card data-testid="minutes-channels">
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>{t('cardTitle')}</CardTitle>
        <CardDescription>{t('cardHint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {list.isError && <ErrorText>{errorMessage(list.error)}</ErrorText>}
        {list.isSuccess && channels.length === 0 && <p className="text-xs text-muted-foreground">{t('empty')}</p>}
        <ul className="space-y-2" data-testid="minutes-channel-list">
          {channels.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant="outline">{t(`kind.${c.kind}`)}</Badge>
              <span>{c.label}</span>
              <span className="text-xs text-muted-foreground">{c.host}</span>
              <ConfirmDialog
                render={<Button type="button" variant="ghost" size="sm" className="ml-auto max-md:min-h-11" loading={removePending && remove.variables?.id === c.id} disabled={removePending} />}
                disabled={removePending}
                destructive
                title={t('removeTitle')}
                description={t('removeConfirm', { label: c.label })}
                confirm={t('remove')}
                onConfirm={() => handleRemove(c.id)}
              >
                {t('remove')}
              </ConfirmDialog>
            </li>
          ))}
        </ul>
        {removeError && <ErrorText>{errorMessage(removeError)}</ErrorText>}

        <form
          className="space-y-3 border-t pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            submitSave();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={kindId}>{t('kindLabel')}</Label>
            <NativeSelect
              id={kindId}
              className="max-md:min-h-11"
              value={activeKind}
              onChange={(e) => {
                if (isMeetingChatKind(e.target.value)) {
                  setKind(e.target.value);
                }
              }}
            >
              {MEETING_CHAT_KINDS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`kind.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor={labelId}>{t('nameLabel')}</Label>
            <Input id={labelId} className="max-md:min-h-11" value={activeLabel} maxLength={CHAT_LABEL_MAX} placeholder={t('namePlaceholder')} onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={urlId}>{t('urlLabel')}</Label>
            <Input
              id={urlId}
              className="max-md:min-h-11"
              value={activeUrl}
              maxLength={CHAT_URL_MAX}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={saveError ? `${urlHintId} ${urlOnceId} ${saveErrorId}` : `${urlHintId} ${urlOnceId}`}
              aria-invalid={Boolean(saveError)}
              onChange={(e) => setUrl(e.target.value)}
            />
            <p id={urlHintId} className="text-xs text-muted-foreground">{activeKind === 'slack' ? t('urlHintSlack') : t('urlHintTeams')}</p>
            <p id={urlOnceId} className="text-xs text-muted-foreground">{t('urlOnce')}</p>
          </div>
          {saveError && <ErrorText id={saveErrorId}>{errorMessage(saveError)}</ErrorText>}
          <Button type="submit" className="max-md:min-h-11" loading={savePending} disabled={savePending || activeLabel.trim() === '' || activeUrl.trim() === ''}>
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
        <DialogTrigger render={<Button type="button" size="sm" variant="outline" className="max-md:min-h-11" />}>{t('open')}</DialogTrigger>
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

// Strip control, bidi/format, zero-width, invisible filler, tag, and lone-surrogate chars from unknown fallback error codes.
const UNSAFE_CODE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2028\u2029\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]/gu;

function sanitizeCode(code: string): string {
  return code.replace(UNSAFE_CODE_CHARS, '').trim();
}

// How the post stands, asked every few seconds while it is queued (the sweep hands it to the job within a minute).
export function PostOutcome({ meetingId, channel }: { meetingId: string; channel: Picked }) {
  const t = useTranslations('meetings.chat');
  const status = useQuery({
    ...orpc.meetings.chat.status.queryOptions({ input: { meetingId, channelId: channel.id } }),
    staleTime: 0,
    refetchInterval: (query) => (query.state.status !== 'error' && query.state.data?.state === 'queued' ? 3000 : false),
  });
  if (status.isError) {
    return (
      <div className="space-y-1" data-testid="chat-outcome">
        <ErrorText>{errorMessage(status.error)}</ErrorText>
      </div>
    );
  }
  const s = status.data;
  if (!s || typeof s.state !== 'string' || s.state === 'none') return null;
  const key =
    s.state === 'sent' && channel.kind === 'teams'
      ? 'result.sentTeams'
      : Object.hasOwn(RESULT_KEY, s.state)
        ? RESULT_KEY[s.state]
        : null;
  if (key === null) return null;
  const detail = typeof s.code === 'string' && s.code !== '' && s.state !== 'sent' ? codeText(t, s.code) : '';
  return (
    <div className="space-y-1" role="status" data-testid="chat-outcome">
      <p className={s.state === 'sent' || s.state === 'queued' ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{t(key, { label: channel.label })}</p>
      {detail !== '' && <p className="text-xs text-muted-foreground">{detail}</p>}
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
  return isResultCode(code) ? t(`result.code.${code}`) : sanitizeCode(code);
}

function ChatBody({ meetingId, onDone }: { meetingId: string; onDone: (channel: Picked) => void }) {
  const preview = useQuery({ ...orpc.meetings.chat.preview.queryOptions({ input: { meetingId } }), ...FRESH });
  if (preview.isPending) return null;
  if (preview.error) return <ErrorText>{errorMessage(preview.error)}</ErrorText>;
  return <ChatForm key={preview.data.factsKey} preview={preview.data} onDone={onDone} onReload={() => void preview.refetch()} />;
}

interface ChatPostVars {
  reqScopeKey: string;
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
  const pickChannelId = useId();
  const scopeKey = `${preview.meetingId}\0${preview.factsKey}`;
  const scopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const submitLockRef = useRef(false);
  const [epoch, setEpoch] = useState(0);
  const copySeqRef = useRef(0);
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
      if (!mountedRef.current || scopeRef.current !== vars.reqScopeKey || epochRef.current !== vars.reqEpoch) {
        return;
      }
      onDone(vars.reqChannel);
    },
    onSettled: (_data, _error, vars) => {
      if (epochRef.current === vars.reqEpoch) {
        submitLockRef.current = false;
      }
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    setEpoch(epochRef.current);
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      submitLockRef.current = false;
      copySeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    epochRef.current += 1;
    submitLockRef.current = false;
    setEpoch(epochRef.current);
    setChannelId(reconcileSelectedChannelId(null, preview.channels));
    setRepeat(false);
    setSearchQuery('');
    setKindFilter('all');
    copySeqRef.current += 1;
    setCopyState('idle');
    post.reset();
  }, [scopeKey, preview.channels, post.reset]);

  const sameScope = scopeRef.current === scopeKey;
  const reconciledChannelId = reconcileSelectedChannelId(sameScope ? channelId : null, preview.channels);

  useEffect(() => {
    if (!sameScope) return;
    if (reconciledChannelId !== channelId) {
      epochRef.current += 1;
      submitLockRef.current = false;
      setEpoch(epochRef.current);
      setChannelId(reconciledChannelId);
      setRepeat(false);
      post.reset();
    }
  }, [sameScope, reconciledChannelId, channelId, post.reset]);

  const activeRepeat = sameScope && repeat;
  const activeSearchQuery = sameScope ? searchQuery : '';
  const activeKindFilter: ChatChannelKindFilter = sameScope ? kindFilter : 'all';
  const activeCopyState = sameScope ? copyState : 'idle';
  const showFilters = preview.channels.length > 3;
  const kindCounts = countChatChannelsByKind(preview.channels);
  const visibleChannels = showFilters ? filterChatChannels(preview.channels, activeKindFilter, activeSearchQuery) : preview.channels;
  const channel = visibleChannels.find((c) => c.id === reconciledChannelId) ?? null;

  // The link is the one the server will write (the preview returns it): only people who can view the meeting get past the sign-in and the meeting's own readers rule.
  const link = preview.link;
  const postMatches =
    sameScope &&
    post.variables?.reqScopeKey === scopeKey &&
    post.variables?.reqEpoch === epoch;
  const postPending = postMatches && post.isPending;
  const postError = postMatches ? post.error : null;
  const needsTick = channel !== null && channel.needsTick;
  const code = (postError as { code?: string } | null)?.code;
  const askTick = needsTick || code === 'CHAT_ALREADY_POSTED';
  const postsLeft = Number.isFinite(preview.postsLeft) ? Math.max(0, Math.floor(preview.postsLeft)) : 0;
  const blocked = channel === null || preview.tooLong || postsLeft === 0 || channel.last === 'busy' || (askTick && !activeRepeat);

  const submitPost = () => {
    if (!sameScope || blocked || postPending || submitLockRef.current || !channel) return;
    const nextEpoch = epochRef.current + 1;
    epochRef.current = nextEpoch;
    submitLockRef.current = true;
    setEpoch(nextEpoch);
    post.mutate({
      reqScopeKey: scopeKey,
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
    const reqScopeKey = scopeKey;
    const settle = (ok: boolean) => {
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqScopeKey) return;
      setCopyState(ok ? 'copied' : 'failed');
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
        <h3 id={pickChannelId} className="text-xs font-medium text-muted-foreground">{t('pickChannel')}</h3>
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
        {preview.channels.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('noChannels')}</p>
        ) : showFilters && visibleChannels.length === 0 ? (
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
          <div
            className="space-y-1 text-sm"
            role="radiogroup"
            aria-labelledby={pickChannelId}
            data-testid="chat-channels"
          >
            {visibleChannels.map((c) => (
              <div key={c.id}>
                <label className="flex flex-wrap items-center gap-2 max-md:min-h-11">
                  <input
                    type="radio"
                    name={radioGroupName}
                    checked={reconciledChannelId === c.id}
                    disabled={postPending}
                    onChange={() => {
                      if (postPending || submitLockRef.current) return;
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
              </div>
            ))}
          </div>
        )}
        {askTick && (
          <label className="flex items-center gap-2 text-xs max-md:min-h-11" data-testid="chat-repeat">
            <Checkbox
              checked={activeRepeat}
              disabled={postPending}
              onCheckedChange={(on) => {
                if (postPending || submitLockRef.current) return;
                setRepeat(on === true);
              }}
            />
            {t('repeat')}
          </label>
        )}
      </section>

      <div className="space-y-2 border-t pt-3">
        <p className="text-xs font-medium text-destructive" data-testid="chat-warning">
          {t('warning')}
        </p>
        <p className="text-xs text-muted-foreground">{postsLeft === 0 ? t('limitReached') : t('postsLeft', { count: String(postsLeft) })}</p>
        {preview.tooLong && <ErrorText>{t('tooLong')}</ErrorText>}
        {postError && <ErrorText>{errorMessage(postError)}</ErrorText>}
        {code === 'STALE_CHAT' && onReload && (
          <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" onClick={onReload} data-testid="chat-reload">
            {t('reload')}
          </Button>
        )}
        <Button type="button" className="max-md:min-h-11" loading={postPending} disabled={blocked || postPending} onClick={submitPost} data-testid="chat-send">
          {t('send')}
        </Button>
      </div>
    </div>
  );
}
