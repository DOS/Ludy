// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): Admin/Owner HR chat notification channel setup (Telegram Bot & Slack Incoming Webhook).
// Secrets are validated and sealed server-side and never displayed back; notifications stay link-only per Vietnam PDPL 91/2025/QH15.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { HR_CHAT_LABEL_MAX, type HrChatChannelKind, type HrChatDeliveryStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Notice } from './ui.tsx';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

const DELIVERY_BADGE: Record<HrChatDeliveryStatus, 'outline' | 'secondary' | 'success' | 'destructive' | 'warning'> = {
  queued: 'outline',
  sending: 'secondary',
  sent: 'success',
  failed: 'destructive',
  skipped: 'outline',
  ambiguous: 'warning',
};

export function HrChatSettingsPanel({
  canManage = true,
}: {
  canManage?: boolean;
}) {
  const t = useTranslations('hrAttendance.chatNotifications');
  const tCommon = useTranslations('common');
  const { dateTime } = useFormat();

  const [kind, setKind] = useState<HrChatChannelKind>('ludy_messenger');
  const [label, setLabel] = useState('');
  const [messengerChannelId, setMessengerChannelId] = useState('');
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [oaAccessToken, setOaAccessToken] = useState('');
  const [oaId, setOaId] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);

  const channelsQ = useQuery({
    ...orpc.hr.chat.channels.queryOptions({ input: {} }),
    enabled: canManage,
  });

  const messengerChannelsQ = useQuery({
    ...orpc.messenger.channelList.queryOptions({ input: { limit: 100 } }),
    enabled: canManage && kind === 'ludy_messenger',
  });

  const availableMessengerChannels = (messengerChannelsQ.data ?? []).filter(
    (c) => c.archivedAt === null && c.kind !== 'dm',
  );
  const effectiveMessengerChannelId =
    messengerChannelId && availableMessengerChannels.some((c) => c.id === messengerChannelId)
      ? messengerChannelId
      : (availableMessengerChannels[0]?.id ?? '');
  const selectedMessengerChannel =
    availableMessengerChannels.find((c) => c.id === effectiveMessengerChannelId) ?? null;

  const remindersPreviewQ = useQuery({
    ...orpc.hr.chat.remindersPreview.queryOptions({ input: {} }),
    enabled: canManage,
  });

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.chat.channels.key({ input: {} }) }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.chat.remindersPreview.key({ input: {} }) }),
    ]);
  };

  const saveM = useMutation({
    mutationFn: async () => {
      if (kind === 'ludy_messenger') {
        const chosenId = effectiveMessengerChannelId;
        const chosenLabel = (
          label.trim() || (selectedMessengerChannel ? `#${selectedMessengerChannel.name}` : '')
        ).slice(0, HR_CHAT_LABEL_MAX);
        return client.hr.chat.save({
          kind: 'ludy_messenger',
          label: chosenLabel,
          messengerChannelId: chosenId,
        });
      }
      if (kind === 'telegram') {
        return client.hr.chat.save({
          kind: 'telegram',
          label: label.trim(),
          botToken: botToken.trim(),
          chatId: chatId.trim(),
        });
      }
      if (kind === 'slack') {
        return client.hr.chat.save({
          kind: 'slack',
          label: label.trim(),
          webhookUrl: webhookUrl.trim(),
        });
      }
      if (kind === 'zalo_oa') {
        const trimmedOaId = oaId.trim();
        return client.hr.chat.save({
          kind: 'zalo_oa',
          label: label.trim(),
          oaAccessToken: oaAccessToken.trim(),
          ...(trimmedOaId ? { oaId: trimmedOaId } : {}),
        });
      }
      throw new Error(`Unsupported channel kind: ${String(kind)}`);
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setLabel('');
      setMessengerChannelId('');
      setBotToken('');
      setChatId('');
      setWebhookUrl('');
      setOaAccessToken('');
      setOaId('');
      setFeedback(t('savedNotice'));
      toast(t('savedNotice'), 'success');
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const toggleM = useMutation({
    mutationFn: (vars: { channelId: string; enabled: boolean }) =>
      client.hr.chat.toggle(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setFeedback(t('updatedNotice'));
      toast(t('updatedNotice'), 'success');
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const removeM = useMutation({
    mutationFn: (vars: { channelId: string }) => client.hr.chat.remove(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setFeedback(t('removedNotice'));
      toast(t('removedNotice'), 'success');
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const testM = useMutation({
    mutationFn: (vars: { channelId: string }) => client.hr.chat.test(vars),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      const msg = res.message || t('testQueuedNotice');
      setFeedback(msg);
      toast(msg, 'success');
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const runRemindersM = useMutation({
    mutationFn: () => client.hr.chat.remindersRun({}),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      const msg = res.quietHours
        ? t('remindersQuietNotice')
        : t('remindersRunResult', {
            attendance: res.attendanceQueued,
            approvals: res.approvalDigestQueued,
            deduplicated: res.deduplicated,
          });
      setFeedback(msg);
      toast(msg, 'success');
      await refresh();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  if (!canManage) return null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    saveM.mutate();
  };

  const activeError =
    saveM.error ?? toggleM.error ?? removeM.error ?? testM.error ?? runRemindersM.error;
  const channels = channelsQ.data?.channels ?? [];
  const deliveries = channelsQ.data?.deliveries ?? [];
  const preview = remindersPreviewQ.data;

  return (
    <Card className="space-y-4 p-5" data-testid="hr-chat-settings-panel">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-foreground">{t('title')}</h3>
          <Badge variant="outline">{t('pdplBadge')}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        <p className="text-xs text-muted-foreground">{t('privacyNotice')}</p>
      </div>

      {feedback && <Notice>{feedback}</Notice>}
      {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

      {channelsQ.isLoading ? (
        <div
          aria-busy="true"
          className="divide-y divide-border rounded-lg bg-muted/30"
          data-testid="hr-chat-channels-skeleton"
        >
          <span className="sr-only">{tCommon('loading')}</span>
          {[0, 1].map((idx) => (
            <div key={idx} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <Skeleton className="h-5 w-20 rounded-full" />
                  <Skeleton className="h-4 w-32" />
                  <Skeleton className="h-5 w-16 rounded-full" />
                </div>
                <Skeleton className="h-3 w-28" />
              </div>
              <div className="flex gap-2">
                <Skeleton className="h-8 w-20 rounded-md" />
                <Skeleton className="h-8 w-16 rounded-md" />
                <Skeleton className="h-8 w-16 rounded-md" />
              </div>
            </div>
          ))}
        </div>
      ) : channelsQ.isError ? (
        <ErrorText>{errorMessage(channelsQ.error)}</ErrorText>
      ) : (
        <div className="space-y-3">
          {channels.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('emptyChannels')}</p>
          ) : (
            <ul className="divide-y divide-border rounded-lg bg-muted/30">
              {channels.map((ch) => (
                <li
                  key={ch.id}
                  className="flex flex-wrap items-center justify-between gap-3 p-3"
                >
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">
                        {ch.kind === 'ludy_messenger'
                          ? t('kindLudyMessenger')
                          : ch.kind === 'telegram'
                            ? t('kindTelegram')
                            : ch.kind === 'slack'
                              ? t('kindSlack')
                              : t('kindZaloOa')}
                      </Badge>
                      <span className="text-sm font-medium text-foreground">{ch.label}</span>
                      <Badge variant={ch.enabled ? 'success' : 'outline'}>
                        {ch.enabled ? t('statusEnabled') : t('statusDisabled')}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t('updatedAtLabel', { time: dateTime(ch.updatedAt) })}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={testM.isPending && testM.variables?.channelId === ch.id}
                      disabled={!ch.enabled || testM.isPending}
                      onClick={() => {
                        setFeedback(null);
                        testM.mutate({ channelId: ch.id });
                      }}
                    >
                      {t('testBtn')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={toggleM.isPending && toggleM.variables?.channelId === ch.id}
                      disabled={toggleM.isPending}
                      onClick={() => {
                        setFeedback(null);
                        toggleM.mutate({ channelId: ch.id, enabled: !ch.enabled });
                      }}
                    >
                      {ch.enabled ? t('disableBtn') : t('enableBtn')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={`${PHONE_TARGET} text-destructive hover:text-destructive`}
                      loading={removeM.isPending && removeM.variables?.channelId === ch.id}
                      disabled={removeM.isPending}
                      onClick={() => {
                        setFeedback(null);
                        removeM.mutate({ channelId: ch.id });
                      }}
                    >
                      {t('removeBtn')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="space-y-3 border-t border-border/60 pt-4" data-testid="hr-chat-reminders-section">
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{t('remindersHeading')}</p>
          <p className="text-xs text-muted-foreground">{t('remindersSubtitle')}</p>
        </div>
        {preview && (
          <p className="text-xs text-muted-foreground" data-testid="hr-chat-reminders-preview-summary">
            {preview.quietHours
              ? t('remindersQuietNotice')
              : t('remindersPreviewSummary', {
                  attendance: preview.attendanceCandidates,
                  approvals: preview.approvalDigestCandidates,
                  deduplicated: preview.deduplicated,
                })}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={remindersPreviewQ.isFetching}
            onClick={() => {
              setFeedback(null);
              void remindersPreviewQ.refetch();
            }}
            data-testid="hr-chat-reminders-preview-btn"
          >
            {t('remindersPreviewBtn')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className={`${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal max-sm:py-2 max-sm:text-left`}
            loading={runRemindersM.isPending}
            disabled={channels.every((c) => !c.enabled)}
            onClick={() => {
              setFeedback(null);
              runRemindersM.mutate();
            }}
            data-testid="hr-chat-reminders-run-btn"
          >
            {t('remindersRunBtn')}
          </Button>
        </div>
      </div>

      <form onSubmit={onSubmit} className="space-y-3 border-t border-border/60 pt-4">
        <p className="text-sm font-medium text-foreground">{t('addHeading')}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="hr-chat-kind">{t('kindLabel')}</Label>
            <div className={PHONE_SELECT_TARGET}>
              <NativeSelect
                id="hr-chat-kind"
                className="w-full max-w-full"
                value={kind}
                onChange={(e) => setKind(e.target.value as HrChatChannelKind)}
              >
                <NativeSelectOption value="ludy_messenger">{t('kindLudyMessenger')}</NativeSelectOption>
                <NativeSelectOption value="telegram">{t('kindTelegram')}</NativeSelectOption>
                <NativeSelectOption value="slack">{t('kindSlack')}</NativeSelectOption>
                <NativeSelectOption value="zalo_oa">{t('kindZaloOa')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="hr-chat-label">{t('channelLabel')}</Label>
            <Input
              id="hr-chat-label"
              className={PHONE_INPUT_TARGET}
              value={label}
              maxLength={80}
              placeholder={
                kind === 'ludy_messenger' && selectedMessengerChannel
                  ? `#${selectedMessengerChannel.name}`
                  : t('channelLabelPlaceholder')
              }
              onChange={(e) => setLabel(e.target.value)}
              required={kind !== 'ludy_messenger'}
            />
          </div>
        </div>

        {kind === 'ludy_messenger' ? (
          <div className="space-y-2">
            <div className="space-y-1.5">
              <Label htmlFor="hr-chat-messenger-channel">{t('messengerChannelLabel')}</Label>
              {messengerChannelsQ.isLoading ? (
                <p className="text-xs text-muted-foreground">{tCommon('loading')}</p>
              ) : messengerChannelsQ.isError ? (
                <ErrorText>{errorMessage(messengerChannelsQ.error)}</ErrorText>
              ) : availableMessengerChannels.length === 0 ? (
                <p className="text-xs text-muted-foreground" data-testid="hr-chat-messenger-empty">
                  {t('messengerEmptyHint')}
                </p>
              ) : (
                <div className={PHONE_SELECT_TARGET}>
                  <NativeSelect
                    id="hr-chat-messenger-channel"
                    className="w-full max-w-full"
                    value={effectiveMessengerChannelId}
                    onChange={(e) => setMessengerChannelId(e.target.value)}
                    data-testid="hr-chat-messenger-select"
                    required
                  >
                    {availableMessengerChannels.map((mc) => (
                      <NativeSelectOption key={mc.id} value={mc.id}>
                        #{mc.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('messengerHelpHint')}</p>
          </div>
        ) : kind === 'telegram' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="hr-chat-bot-token">{t('botTokenLabel')}</Label>
              <Input
                id="hr-chat-bot-token"
                type="password"
                autoComplete="new-password"
                className={PHONE_INPUT_TARGET}
                value={botToken}
                placeholder={t('botTokenPlaceholder')}
                onChange={(e) => setBotToken(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hr-chat-group-id">{t('chatIdLabel')}</Label>
              <Input
                id="hr-chat-group-id"
                className={PHONE_INPUT_TARGET}
                value={chatId}
                placeholder={t('chatIdPlaceholder')}
                onChange={(e) => setChatId(e.target.value)}
                required
              />
            </div>
          </div>
        ) : kind === 'slack' ? (
          <div className="space-y-1.5">
            <Label htmlFor="hr-chat-slack-url">{t('webhookUrlLabel')}</Label>
            <Input
              id="hr-chat-slack-url"
              type="password"
              autoComplete="new-password"
              className={PHONE_INPUT_TARGET}
              value={webhookUrl}
              placeholder={t('webhookUrlPlaceholder')}
              onChange={(e) => setWebhookUrl(e.target.value)}
              required
            />
          </div>
        ) : kind === 'zalo_oa' ? (
          <div className="space-y-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="hr-chat-zalo-token">{t('oaAccessTokenLabel')}</Label>
                <Input
                  id="hr-chat-zalo-token"
                  type="password"
                  autoComplete="new-password"
                  className={PHONE_INPUT_TARGET}
                  value={oaAccessToken}
                  placeholder={t('oaAccessTokenPlaceholder')}
                  onChange={(e) => setOaAccessToken(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="hr-chat-zalo-oa-id">{t('oaIdLabel')}</Label>
                <Input
                  id="hr-chat-zalo-oa-id"
                  className={PHONE_INPUT_TARGET}
                  value={oaId}
                  maxLength={64}
                  placeholder={t('oaIdPlaceholder')}
                  onChange={(e) => setOaId(e.target.value)}
                />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{t('zaloHelpHint')}</p>
          </div>
        ) : null}

        <div className="flex justify-end">
          <Button
            type="submit"
            className={PHONE_TARGET}
            loading={saveM.isPending}
            disabled={kind === 'ludy_messenger' && !effectiveMessengerChannelId}
          >
            {t('saveBtn')}
          </Button>
        </div>
      </form>

      {deliveries.length > 0 && (
        <div className="space-y-2 border-t border-border/60 pt-4">
          <p className="text-xs font-medium text-muted-foreground">
            {t('recentDeliveriesHeading')}
          </p>
          <ul className="space-y-1.5 text-xs">
            {deliveries.slice(0, 5).map((d) => (
              <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                <div className="flex items-center gap-2">
                  <Badge variant={DELIVERY_BADGE[d.status]}>{t(`deliveryStatus.${d.status}`)}</Badge>
                  <span>{d.kind}</span>
                  {d.lastErrorCode && <span className="text-destructive">({d.lastErrorCode})</span>}
                </div>
                <span>{dateTime(d.sentAt ?? d.createdAt)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
