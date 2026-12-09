// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-1, #7126): Employee self-service Telegram opt-in & explicit PDPL consent card on /hr/my.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, Notice, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';

export function HrSelfChatLinkCard() {
  const t = useTranslations('hrMy.chatLink');
  const { dateTime } = useFormat();

  const [channelId, setChannelId] = useState('');
  const [externalChatId, setExternalChatId] = useState('');
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const linkQ = useQuery(orpc.hr.self.chatLink.get.queryOptions({ input: {} }));

  const firstChannelId = linkQ.data?.channels[0]?.id ?? '';
  useEffect(() => {
    if (!channelId && firstChannelId) {
      setChannelId(firstChannelId);
    }
  }, [channelId, firstChannelId]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: orpc.hr.self.chatLink.get.key({ input: {} }) });
  };

  const saveM = useMutation({
    mutationFn: () =>
      client.hr.self.chatLink.save({
        channelId,
        externalChatId: externalChatId.trim(),
        consentAccepted: true,
      }),
    onSuccess: async (saved) => {
      setExternalChatId('');
      setConsentAccepted(false);
      setFeedback(saved.activeLink?.kind === 'zalo_oa' ? t('savedZaloNotice') : t('savedNotice'));
      await refresh();
    },
  });

  const revokeM = useMutation({
    mutationFn: (vars: { channelId?: string; kind?: 'telegram' | 'zalo_oa' }) =>
      client.hr.self.chatLink.revoke(vars.channelId ? { channelId: vars.channelId } : {}),
    onSuccess: async (_data, vars) => {
      setFeedback(vars.kind === 'zalo_oa' ? t('revokedZaloNotice') : t('revokedNotice'));
      await refresh();
    },
  });

  if (linkQ.isLoading) {
    return (
      <Card className="p-5">
        <RowsSkeleton rows={2} />
      </Card>
    );
  }
  if (linkQ.isError) {
    return (
      <Card className="p-5">
        <ErrorText>{errorMessage(linkQ.error)}</ErrorText>
      </Card>
    );
  }
  const state = linkQ.data;
  if (!state || !state.linkedEmployee) return null;

  const activeLink = state.activeLink;
  const activeError = saveM.error ?? revokeM.error;
  const selectedChannel = state.channels.find((ch) => ch.id === channelId) ?? state.channels[0] ?? null;
  const isZaloSelected = selectedChannel?.kind === 'zalo_oa';
  const isZaloActive = activeLink?.kind === 'zalo_oa';
  const externalChatIdInputId = isZaloSelected ? 'hr-self-zalo-id' : 'hr-self-telegram-id';

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!consentAccepted || !channelId) return;
    setFeedback(null);
    saveM.mutate();
  };

  return (
    <Card className="space-y-4 p-5" data-testid="hr-self-chat-link-card">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-foreground">{t('title')}</h3>
          <Badge variant={activeLink ? 'success' : 'outline'}>
            {activeLink ? t('badgeLinked') : t('badgeUnlinked')}
          </Badge>
        </div>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        <p className="text-xs text-muted-foreground">{t('privacyNotice')}</p>
      </div>

      {feedback && <Notice>{feedback}</Notice>}
      {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

      {activeLink ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 p-3">
          <div className="space-y-0.5 text-sm">
            <p className="font-medium text-foreground">
              {isZaloActive
                ? t('linkedSummaryZalo', { chatId: String(activeLink.externalChatId) })
                : t('linkedSummary', { chatId: String(activeLink.externalChatId) })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('consentedAt', { time: dateTime(activeLink.consentGivenAt) })}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={revokeM.isPending}
            onClick={() => {
              setFeedback(null);
              revokeM.mutate({ channelId: activeLink.channelId, kind: activeLink.kind });
            }}
          >
            {revokeM.isPending
              ? t('revokingBtn')
              : isZaloActive
                ? t('revokeZaloBtn')
                : t('revokeBtn')}
          </Button>
        </div>
      ) : state.channels.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('noChannelAvailable')}</p>
      ) : (
        <form onSubmit={onSubmit} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="hr-self-chat-channel">{t('channelLabel')}</Label>
              <div className={PHONE_SELECT_TARGET}>
                <NativeSelect
                  id="hr-self-chat-channel"
                  value={channelId}
                  onChange={(e) => setChannelId(e.target.value)}
                >
                  {state.channels.map((ch) => (
                    <NativeSelectOption key={ch.id} value={ch.id}>
                      {`${ch.label} (${ch.kind === 'zalo_oa' ? t('channelKindZaloOa') : t('channelKindTelegram')})`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={externalChatIdInputId}>
                {isZaloSelected ? t('externalChatIdZaloLabel') : t('externalChatIdLabel')}
              </Label>
              <Input
                id={externalChatIdInputId}
                className={PHONE_INPUT_TARGET}
                value={externalChatId}
                placeholder={isZaloSelected ? t('externalChatIdZaloPlaceholder') : t('externalChatIdPlaceholder')}
                onChange={(e) => setExternalChatId(e.target.value)}
                required
              />
            </div>
          </div>

          {isZaloSelected && (
            <p className="text-xs text-muted-foreground">{t('zaloFollowerHint')}</p>
          )}

          <label
            htmlFor="hr-self-chat-consent"
            className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-md border border-border/60 p-2.5 text-xs text-foreground"
          >
            <Checkbox
              id="hr-self-chat-consent"
              className="mt-0.5"
              checked={consentAccepted}
              onCheckedChange={(checked) => setConsentAccepted(Boolean(checked))}
              required
            />
            <span>{isZaloSelected ? t('consentZaloLabel') : t('consentLabel')}</span>
          </label>

          <div className="flex justify-end">
            <Button
              type="submit"
              className={PHONE_TARGET}
              disabled={!consentAccepted || !channelId || saveM.isPending}
            >
              {saveM.isPending
                ? t('savingBtn')
                : isZaloSelected
                  ? t('saveZaloBtn')
                  : t('saveBtn')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
