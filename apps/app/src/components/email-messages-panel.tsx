// SPDX-License-Identifier: AGPL-3.0-only
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { EMAIL_MESSAGE_STATUSES, EMAIL_STREAMS, type EmailMessageStatus, type EmailStream } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { useDebounced } from '../lib/use-debounced.ts';

const STATUS_BADGE_VARIANT: Record<EmailMessageStatus, 'outline' | 'secondary' | 'destructive'> = {
  queued: 'outline',
  scheduled: 'outline',
  sending: 'outline',
  sent: 'secondary',
  delivered: 'secondary',
  bounced: 'destructive',
  complained: 'destructive',
  suppressed: 'outline',
  failed: 'destructive',
  ambiguous: 'outline',
  cancelled: 'outline',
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
          <Table>
            <TableCaption className="sr-only">{t('title')}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('colRecipient')}</TableHead>
                <TableHead scope="col">{t('colTemplate')}</TableHead>
                <TableHead scope="col">{t('colStream')}</TableHead>
                <TableHead scope="col">{t('colStatus')}</TableHead>
                <TableHead scope="col">{t('colEvent')}</TableHead>
                <TableHead scope="col">{t('colTime')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {messages.data.messages.map((msg) => (
                <TableRow key={msg.id} data-testid="email-message-row">
                  <TableCell className="text-foreground">{msg.toAddress ?? t('purgedRecipient')}</TableCell>
                  <TableCell className="text-muted-foreground">
                    <div className="space-y-1">
                      <span>{msg.templateKey}</span>
                      {msg.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1" data-testid="email-message-tags">
                          {msg.tags.map((tag) => (
                            <Badge key={tag.name} variant="outline" className="font-mono text-xs">
                              {`${tag.name}:${tag.value}`}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{t(`streams.${msg.stream}`)}</TableCell>
                  <TableCell>
                    <Badge variant={STATUS_BADGE_VARIANT[msg.status]}>{t(`statuses.${msg.status}`)}</Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {msg.lastEvent ? t(`events.${msg.lastEvent.kind}`) : '-'}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {dateTime(msg.sentAt ?? msg.scheduledAt ?? msg.createdAt)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </div>
  );
}
