// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): Admin/Owner HR chat notification channel setup (Telegram Bot & Slack Incoming Webhook).
// Secrets are validated and sealed server-side and never displayed back; notifications stay link-only per Vietnam PDPL 91/2025/QH15.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { HrChatChannelKind, HrChatDeliveryStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Notice, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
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
  const { dateTime } = useFormat();

  const [kind, setKind] = useState<HrChatChannelKind>('telegram');
  const [label, setLabel] = useState('');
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
    onSuccess: async () => {
      setLabel('');
      setBotToken('');
      setChatId('');
      setWebhookUrl('');
      setOaAccessToken('');
      setOaId('');
      setFeedback(t('savedNotice'));
      await refresh();
    },
  });

  const toggleM = useMutation({
    mutationFn: (vars: { channelId: string; enabled: boolean }) =>
      client.hr.chat.toggle(vars),
    onSuccess: async () => {
      setFeedback(t('updatedNotice'));
      await refresh();
    },
  });

  const removeM = useMutation({
    mutationFn: (vars: { channelId: string }) => client.hr.chat.remove(vars),
    onSuccess: async () => {
      setFeedback(t('removedNotice'));
      await refresh();
    },
  });

  const testM = useMutation({
    mutationFn: (vars: { channelId: string }) => client.hr.chat.test(vars),
    onSuccess: async (res) => {
      setFeedback(res.message || t('testQueuedNotice'));
      await refresh();
    },
  });

  const runRemindersM = useMutation({
    mutationFn: () => client.hr.chat.remindersRun({}),
    onSuccess: async (res) => {
      setFeedback(
        res.quietHours
          ? t('remindersQuietNotice')
          : t('remindersRunResult', {
              attendance: res.attendanceQueued,
              approvals: res.approvalDigestQueued,
              deduplicated: res.deduplicated,
            }),
      );
      await refresh();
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
        <RowsSkeleton rows={2} />
      ) : channelsQ.isError ? (
        <ErrorText>{errorMessage(channelsQ.error)}</ErrorText>
      ) : (
        <div className="space-y-3">
          {channels.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('emptyChannels')}</p>
          ) : (
            <ul className="space-y-2">
              {channels.map((ch) => (
                <li
                  key={ch.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 p-3"
                >
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">
                        {ch.kind === 'telegram'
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
            disabled={remindersPreviewQ.isFetching}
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
            className={PHONE_TARGET}
            disabled={runRemindersM.isPending || channels.every((c) => !c.enabled)}
            onClick={() => {
              setFeedback(null);
              runRemindersM.mutate();
            }}
            data-testid="hr-chat-reminders-run-btn"
          >
            {runRemindersM.isPending ? t('remindersRunningBtn') : t('remindersRunBtn')}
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
                value={kind}
                onChange={(e) => setKind(e.target.value as HrChatChannelKind)}
              >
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
              placeholder={t('channelLabelPlaceholder')}
              onChange={(e) => setLabel(e.target.value)}
              required
            />
          </div>
        </div>

        {kind === 'telegram' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="hr-chat-bot-token">{t('botTokenLabel')}</Label>
              <Input
                id="hr-chat-bot-token"
                type="password"
                autoComplete="off"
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
              autoComplete="off"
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
                  autoComplete="off"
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
            disabled={saveM.isPending}
          >
            {saveM.isPending ? t('savingBtn') : t('saveBtn')}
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
