// SPDX-License-Identifier: AGPL-3.0-only
// Meeting bot in-call consent, Zoom host/participant disclosure controls, and one-click stop and delete (ADR-0052 L4b-5, #6083).
// Shown only to the meeting recorder while MEETINGS_BOT is enabled and the meeting has a bot session. No audio is stored until the
// recorder confirms participants have been told; stopping ends the stream/session immediately and deletes unfinalized live pieces and preview lines.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BotStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { RecordingNotice } from './recording-notice.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { BOT_NOTICE_WAIT_POLL_MS, isNoticeWaitPollLapsed } from '../lib/meeting-integrations-workbench.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

export const BOT_POLL_MS = 10_000;

// A session still waiting for the recorder's click on the notice counts as active whatever its capture says: while the notice is not confirmed the kernel refuses the bot's pieces, a refused piece renews no
// heartbeat, and the capture reads as lapsed after 90 seconds (#7106). The card keeps reading its status, so the click that ends the wait is shown as soon as it is made.
// The wait is bounded: a bot that died before the click leaves the session claimed and unconfirmed, and the card must not read it for as long as it is open. After NOTICE_WAIT_POLL_MS from the claim the card
// stops polling on its own (the confirm button still works and reads the status again when it is clicked).
export const NOTICE_WAIT_POLL_MS = BOT_NOTICE_WAIT_POLL_MS;
export function botActive(status: BotStatus, now: number = Date.now()): boolean {
  const session = status.session;
  if (!status.enabled || !session) return false;
  if (session.status === 'waiting') return true;
  if (session.status !== 'claimed') return false;
  if (session.captureOpen) return true;
  const claimedAt = session.claimedAt === null ? Number.NaN : Date.parse(session.claimedAt);
  return session.noticeConfirmedAt === null && Number.isFinite(claimedAt) && now - claimedAt < NOTICE_WAIT_POLL_MS;
}

export function MeetingBotCard({
  meetingId,
  isRecorder,
  meetingLanguage,
}: {
  meetingId: string;
  isRecorder: boolean;
  meetingLanguage: string;
}) {
  if (!isRecorder) return null;
  return <BotCardContent key={meetingId} meetingId={meetingId} meetingLanguage={meetingLanguage} />;
}

interface BotStoppedSummary {
  meetingId: string;
  chunksDiscarded: number;
  liveLinesDeleted: number;
}

function BotCardContent({ meetingId, meetingLanguage }: { meetingId: string; meetingLanguage: string }) {
  const t = useTranslations('meetings.bot');
  const f = useFormat();
  const titleId = useId();
  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meetingId);
  const [actionError, setActionError] = useState<unknown>(null);
  const [stoppedSummary, setStoppedSummary] = useState<BotStoppedSummary | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeMeetingIdRef.current = meetingId;
  }, [meetingId]);

  const status = useQuery({
    ...orpc.meetings.bot.status.queryOptions({ input: { meetingId } }),
    refetchInterval: (q) => (q.state.data && botActive(q.state.data) ? BOT_POLL_MS : false),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.bot.status.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.liveStatus.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
  };

  const confirmNotice = useMutation({
    mutationFn: (targetMeetingId: string) => orpc.meetings.bot.confirmNotice.call({ meetingId: targetMeetingId, confirmed: true }),
    onSuccess: () => {
      invalidate();
    },
    onError: (err, targetMeetingId) => {
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      setActionError(err);
    },
  });

  const stopBot = useMutation({
    mutationFn: (targetMeetingId: string) => orpc.meetings.bot.stop.call({ meetingId: targetMeetingId }),
    onSuccess: (result, targetMeetingId) => {
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId && result?.stopped) {
        setStoppedSummary({
          meetingId: targetMeetingId,
          chunksDiscarded: result.chunksDiscarded,
          liveLinesDeleted: result.liveLinesDeleted,
        });
      }
      invalidate();
    },
    onError: (err, targetMeetingId) => {
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      setActionError(err);
    },
  });

  const data = status.data;
  if (!data?.enabled || !data.session) return null;

  const session = data.session;
  const error = status.error ?? actionError;
  const badgeLabel =
    session.status === 'ended' && session.captureLost
      ? t('states.lost')
      : session.status === 'waiting'
        ? t('states.waiting')
        : session.status === 'claimed'
          ? t('states.claimed')
          : t('states.ended');
  const showStopButton = session.status !== 'ended' || session.chunkCount > 0 || session.captureOpen;
  const noticeWaitLapsed = isNoticeWaitPollLapsed(data);
  const visibleStoppedSummary = stoppedSummary !== null && stoppedSummary.meetingId === meetingId ? stoppedSummary : null;

  const handleConfirmNotice = () => {
    stopBot.reset();
    confirmNotice.reset();
    setActionError(null);
    setStoppedSummary(null);
    confirmNotice.mutate(meetingId);
  };

  const handleStopBot = () => {
    confirmNotice.reset();
    stopBot.reset();
    setActionError(null);
    stopBot.mutate(meetingId);
  };

  const handleRefreshStatus = () => {
    confirmNotice.reset();
    stopBot.reset();
    setActionError(null);
    void status.refetch();
  };

  return (
    <Card data-testid="meeting-bot-card" role="region" aria-labelledby={titleId}>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle id={titleId} role="heading" aria-level={2} className="text-base font-medium">
              {t('title')}
            </CardTitle>
            <Badge variant={session.status === 'ended' ? 'outline' : 'secondary'} data-testid="meeting-bot-badge">
              {badgeLabel}
            </Badge>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={`${TOUCH_BUTTON} max-md:min-h-11`}
            loading={status.isFetching}
            disabled={status.isFetching}
            onClick={handleRefreshStatus}
            data-testid="meeting-bot-refresh"
          >
            {t('workbench.refreshStatus')}
          </Button>
        </div>
        <CardDescription className="text-xs text-muted-foreground">{t('draftGateNote')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {error !== null && error !== undefined && <ErrorText>{errorMessage(error)}</ErrorText>}

        {visibleStoppedSummary && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-md border border-border bg-muted/40 p-3 text-xs"
            data-testid="meeting-bot-stopped-summary"
          >
            {t('stoppedSummary', {
              chunks: String(visibleStoppedSummary.chunksDiscarded),
              lines: String(visibleStoppedSummary.liveLinesDeleted),
            })}
          </div>
        )}

        {session.status === 'ended' && session.captureLost && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-md border border-warning/50 bg-warning/10 p-3 text-xs"
            data-testid="meeting-bot-lost"
          >
            {t('streamLost')}
          </div>
        )}

        <div className="space-y-3 rounded-md border border-border p-3">
          <RecordingNotice meetingLanguage={meetingLanguage} />
          {session.noticeConfirmedAt ? (
            <div role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="meeting-bot-notice-confirmed">
              {t('noticeConfirmedAt', { time: f.dateTime(session.noticeConfirmedAt) })}
            </div>
          ) : session.status !== 'ended' ? (
            <div className="space-y-2 rounded-md border border-warning/50 bg-warning/10 p-3">
              <p role="status" aria-live="polite" className="text-xs font-medium text-foreground" data-testid="meeting-bot-notice-pending">
                {t('noticePending')}
              </p>
              {noticeWaitLapsed && (
                <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="meeting-bot-poll-paused">
                  {t('workbench.noticeWaitPaused')}
                </p>
              )}
              <Button
                type="button"
                size="sm"
                className={`${TOUCH_BUTTON} max-md:min-h-11`}
                loading={confirmNotice.isPending}
                onClick={handleConfirmNotice}
                data-testid="meeting-bot-confirm-notice"
              >
                {t('confirmNotice')}
              </Button>
            </div>
          ) : null}
        </div>

        <div className="space-y-1.5 rounded-md bg-muted/40 p-3 text-xs text-muted-foreground" data-testid="meeting-bot-zoom-controls">
          <div className="font-medium text-foreground">{t('zoomControlsTitle')}</div>
          <ul className="list-disc space-y-1 pl-4">
            <li>{t('zoomDisclosureBanner')}</li>
            <li>{t('zoomHostControls')}</li>
            <li>{t('zoomNoHostRemove')}</li>
          </ul>
        </div>

        {showStopButton && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <span className="text-xs text-muted-foreground">{t('chunkCount', { count: String(session.chunkCount) })}</span>
            <ConfirmDialog
              render={
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className={`${TOUCH_BUTTON} max-md:min-h-11`}
                  loading={stopBot.isPending}
                  data-testid="meeting-bot-stop"
                />
              }
              destructive
              title={t('stopConfirmTitle')}
              description={t('stopConfirmDesc')}
              confirm={t('stopConfirmButton')}
              onConfirm={handleStopBot}
            >
              {t('stopAndDelete')}
            </ConfirmDialog>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
