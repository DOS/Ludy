// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { EMAIL_MESSAGE_STATUSES, EMAIL_STREAMS, type EmailMessageStatus, type EmailStream } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { useDebounced } from '../lib/use-debounced.ts';

const STATUS_BADGE_VARIANT: Record<EmailMessageStatus, 'outline' | 'secondary' | 'destructive'> = {
  queued: 'outline',
  sending: 'outline',
  sent: 'secondary',
  delivered: 'secondary',
  bounced: 'destructive',
  complained: 'destructive',
  suppressed: 'outline',
  failed: 'destructive',
  ambiguous: 'outline',
};

export function EmailMessagesPanel() {
  const t = useTranslations('email.messages');
  const { dateTime } = useFormat();
  const [recipient, setRecipient] = useState('');
  const [status, setStatus] = useState<EmailMessageStatus | ''>('');
  const [stream, setStream] = useState<EmailStream | ''>('');

  const trimmedRecipient = useDebounced(recipient.trim(), 300);
  const messages = useQuery(
    orpc.email.messages.queryOptions({
      input: {
        ...(trimmedRecipient ? { recipient: trimmedRecipient } : {}),
        ...(status ? { status } : {}),
        ...(stream ? { stream } : {}),
        limit: 50,
        offset: 0,
      },
    }),
  );

  return (
    <div className="space-y-4" data-testid="email-messages-panel">
      <Card className="space-y-3 p-4">
        <div className="space-y-1">
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <Field label={t('searchLabel')} id="email-msg-recipient">
            {(control) => (
              <Input
                {...control}
                type="search"
                className="min-h-11"
                value={recipient}
                placeholder={t('searchPlaceholder')}
                onChange={(e) => setRecipient(e.target.value)}
              />
            )}
          </Field>
          <Field label={t('statusLabel')} id="email-msg-status">
            {(control) => (
              <NativeSelect
                {...control}
                className="min-h-11"
                value={status}
                onChange={(e) => setStatus(e.target.value as EmailMessageStatus | '')}
              >
                <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
                {EMAIL_MESSAGE_STATUSES.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {t(`statuses.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
          <Field label={t('streamLabel')} id="email-msg-stream">
            {(control) => (
              <NativeSelect
                {...control}
                className="min-h-11"
                value={stream}
                onChange={(e) => setStream(e.target.value as EmailStream | '')}
              >
                <NativeSelectOption value="">{t('allStreams')}</NativeSelectOption>
                {EMAIL_STREAMS.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`streams.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        </div>
      </Card>

      {messages.isError ? (
        <ErrorText>{t('loadError')}</ErrorText>
      ) : !messages.data ? (
        <CardSkeleton />
      ) : messages.data.messages.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <Card className="space-y-3 p-4">
          <p className="text-xs text-muted-foreground">{t('totalCount', { count: String(messages.data.total) })}</p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">{t('title')}</caption>
              <thead>
                <tr className="border-b border-border text-xs text-muted-foreground">
                  <th scope="col" className="py-2 pe-3 font-normal">{t('colRecipient')}</th>
                  <th scope="col" className="py-2 pe-3 font-normal">{t('colTemplate')}</th>
                  <th scope="col" className="py-2 pe-3 font-normal">{t('colStream')}</th>
                  <th scope="col" className="py-2 pe-3 font-normal">{t('colStatus')}</th>
                  <th scope="col" className="py-2 pe-3 font-normal">{t('colEvent')}</th>
                  <th scope="col" className="py-2 font-normal">{t('colTime')}</th>
                </tr>
              </thead>
              <tbody>
                {messages.data.messages.map((msg) => (
                  <tr key={msg.id} className="border-b border-border last:border-b-0" data-testid="email-message-row">
                    <td className="py-2 pe-3 text-foreground">{msg.toAddress ?? t('purgedRecipient')}</td>
                    <td className="py-2 pe-3 text-muted-foreground">{msg.templateKey}</td>
                    <td className="py-2 pe-3 text-muted-foreground">{t(`streams.${msg.stream}`)}</td>
                    <td className="py-2 pe-3">
                      <Badge variant={STATUS_BADGE_VARIANT[msg.status]}>{t(`statuses.${msg.status}`)}</Badge>
                    </td>
                    <td className="py-2 pe-3 text-muted-foreground">
                      {msg.lastEvent ? t(`events.${msg.lastEvent.kind}`) : '-'}
                    </td>
                    <td className="py-2 text-muted-foreground">{dateTime(msg.sentAt ?? msg.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
