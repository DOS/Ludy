// SPDX-License-Identifier: AGPL-3.0-only
// Settings card for one fixed away message outside working hours (#6830, owner decision 2026-12-06):
// Messenger (facebook_page) and Zalo OA (zalo_oa) only; WhatsApp is explicitly excluded.
// Owners and admins configure the fixed text, working hours (Asia/Ho_Chi_Minh default), and channels,
// and must explicitly approve the text before it can send. Any edit to the text resets approval.
// AI part: none for the away message itself (fixed text, works identically with AI off); Dy still drafts
// the real reply as a proposal for a person.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  AWAY_REPLY_ALLOWED_CHANNELS,
  AWAY_REPLY_TEXT_MAX,
  type AwayReplyChannel,
  type ConversationAwayReply,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;

// 30-minute increments from 00:00 (0) to 23:30 (1410) for start, and 00:30 (30) to 24:00 (1440) for end.
const START_MINUTES = Array.from({ length: 48 }, (_, i) => i * 30);
const END_MINUTES = Array.from({ length: 48 }, (_, i) => (i + 1) * 30);

function formatMinute(minute: number): string {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function AwayAutoReplyCard() {
  const t = useTranslations('conversations');
  const key = orpc.conversations.awayReply.queryKey({ input: {} });
  const current = useQuery(orpc.conversations.awayReply.queryOptions({ input: {} }));

  const [enabled, setEnabled] = useState(false);
  const [text, setText] = useState('');
  const [workDays, setWorkDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [startMinute, setStartMinute] = useState(510);
  const [endMinute, setEndMinute] = useState(1050);
  const [channels, setChannels] = useState<AwayReplyChannel[]>([...AWAY_REPLY_ALLOWED_CHANNELS]);
  const [dirty, setDirty] = useState(false);

  const syncFromServer = (data: ConversationAwayReply) => {
    setEnabled(data.enabled);
    setText(data.text ?? '');
    setWorkDays(data.workDays);
    setStartMinute(data.startMinute);
    setEndMinute(data.endMinute);
    setChannels(data.channels);
    setDirty(false);
  };

  useEffect(() => {
    if (current.data && !dirty) syncFromServer(current.data);
  }, [current.data, dirty]);

  const save = useMutation({
    scope: { id: 'away-auto-reply' },
    mutationFn: () =>
      client.conversations.setAwayReply({
        enabled,
        text: text.trim() === '' ? null : text.trim(),
        timezone: current.data?.timezone ?? 'Asia/Ho_Chi_Minh',
        workDays,
        startMinute,
        endMinute,
        channels,
      }),
    onSuccess: (saved) => {
      queryClient.setQueryData(key, saved);
      syncFromServer(saved);
    },
  });

  const approve = useMutation({
    scope: { id: 'away-auto-reply' },
    mutationFn: (approvedText: string) => client.conversations.approveAwayReply({ text: approvedText }),
    onSuccess: (saved) => {
      queryClient.setQueryData(key, saved);
      syncFromServer(saved);
    },
  });

  const heading = <h2 className="text-sm font-medium text-muted-foreground">{t('awayReply.title')}</h2>;
  if (current.isError) {
    return (
      <Card className="block space-y-2 p-4" data-testid="away-auto-reply-error">
        {heading}
        <ErrorText>{errorMessage(current.error)}</ErrorText>
        <Button type="button" size="sm" variant="outline" onClick={() => void current.refetch()}>
          {t('retention.retry')}
        </Button>
      </Card>
    );
  }
  if (!current.data) return null;

  const stored = current.data;
  const trimmedText = text.trim();
  const textEdited = trimmedText !== (stored.text ?? '');
  const canApprove = !dirty && !textEdited && stored.text !== null && !stored.approved;
  const invalidHours = endMinute <= startMinute;

  const toggleDay = (day: number) => {
    setDirty(true);
    setWorkDays((prev) => (prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)));
  };

  const toggleChannel = (ch: AwayReplyChannel) => {
    setDirty(true);
    setChannels((prev) => (prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch]));
  };

  return (
    <Card className="block space-y-4 p-4" data-testid="away-auto-reply">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <span
          className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
          data-testid="away-auto-reply-status"
        >
          {stored.approved && !textEdited ? t('awayReply.statusApproved') : t('awayReply.statusPending')}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">{t('awayReply.hint')}</p>

      <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
        <input
          type="checkbox"
          className="h-4 w-4 accent-primary"
          checked={enabled}
          data-testid="away-auto-reply-enabled"
          onChange={(e) => {
            setDirty(true);
            setEnabled(e.target.checked);
          }}
        />
        <span>{t('awayReply.enableLabel')}</span>
      </label>

      <div className="space-y-1">
        <label htmlFor="away-auto-reply-text" className="block text-sm font-medium text-foreground">
          {t('awayReply.textLabel')}
        </label>
        <textarea
          id="away-auto-reply-text"
          rows={3}
          maxLength={AWAY_REPLY_TEXT_MAX}
          value={text}
          placeholder={t('awayReply.textPlaceholder')}
          data-testid="away-auto-reply-text"
          className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          onChange={(e) => {
            setDirty(true);
            setText(e.target.value);
          }}
        />
        <p className="text-xs text-muted-foreground">{t('awayReply.approvalNote')}</p>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-foreground">{t('awayReply.workDaysLabel')}</legend>
        <div className="flex flex-wrap gap-2">
          {WEEKDAYS.map((day) => {
            const active = workDays.includes(day);
            return (
              <Button
                key={day}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                className="min-h-11 min-w-11 md:min-h-8 md:min-w-9"
                aria-pressed={active}
                data-testid={`away-auto-reply-day-${day}`}
                onClick={() => toggleDay(day)}
              >
                {t(`awayReply.day${day}`)}
              </Button>
            );
          })}
        </div>
      </fieldset>

      <div className="grid gap-3 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          <span>{t('awayReply.startLabel')}</span>
          <NativeSelect
            className="w-full [&_select]:h-11 md:[&_select]:h-8"
            value={String(startMinute)}
            data-testid="away-auto-reply-start"
            onChange={(e) => {
              setDirty(true);
              setStartMinute(Number(e.target.value));
            }}
          >
            {START_MINUTES.map((m) => (
              <option key={m} value={String(m)}>
                {formatMinute(m)}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span>{t('awayReply.endLabel')}</span>
          <NativeSelect
            className="w-full [&_select]:h-11 md:[&_select]:h-8"
            value={String(endMinute)}
            data-testid="away-auto-reply-end"
            onChange={(e) => {
              setDirty(true);
              setEndMinute(Number(e.target.value));
            }}
          >
            {END_MINUTES.map((m) => (
              <option key={m} value={String(m)}>
                {formatMinute(m)}
              </option>
            ))}
          </NativeSelect>
        </label>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium text-foreground">{t('awayReply.channelsLabel')}</legend>
        <div className="flex flex-wrap gap-4">
          {AWAY_REPLY_ALLOWED_CHANNELS.map((ch) => (
            <label key={ch} className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
              <input
                type="checkbox"
                className="h-4 w-4 accent-primary"
                checked={channels.includes(ch)}
                data-testid={`away-auto-reply-channel-${ch}`}
                onChange={() => toggleChannel(ch)}
              />
              <span>{t(`awayReply.channel_${ch}`)}</span>
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t('awayReply.whatsappExcluded')}</p>
      </fieldset>

      {invalidHours && <ErrorText>{t('awayReply.invalidHours')}</ErrorText>}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      {approve.error && <ErrorText>{errorMessage(approve.error)}</ErrorText>}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11 md:min-h-8"
          disabled={!dirty || invalidHours || save.isPending}
          data-testid="away-auto-reply-save"
          onClick={() => save.mutate()}
        >
          {t('awayReply.save')}
        </Button>
        {canApprove && stored.text && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-8"
            disabled={approve.isPending}
            data-testid="away-auto-reply-approve"
            onClick={() => approve.mutate(stored.text as string)}
          >
            {t('awayReply.approve')}
          </Button>
        )}
      </div>
    </Card>
  );
}
