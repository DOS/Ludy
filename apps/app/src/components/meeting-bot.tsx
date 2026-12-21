// SPDX-License-Identifier: AGPL-3.0-only
// Meeting bot in-call consent, Zoom host/participant disclosure controls, and one-click stop and delete (ADR-0052 L4b-5, #6083).
// Shown only to the meeting recorder while MEETINGS_BOT is enabled and the meeting has a bot session. No audio is stored until the
// recorder confirms participants have been told; stopping ends the stream/session immediately and deletes unfinalized live pieces and preview lines.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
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

const STRICT_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const MAX_ISO_TIMESTAMP_CHARS = 64;
const MINUTE_MS = 60_000;
const FALLBACK_CONFIRMED_TIME = '-';
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * Parses a strict ISO-8601 timestamp with explicit timezone and validates the Gregorian calendar date
 * via a Date.UTC round-trip so impossible rollover dates (such as 2026-02-31 or 2026-02-29) return null.
 */
export function parseStrictIsoMs(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ISO_TIMESTAMP_CHARS) return null;
  const match = STRICT_ISO_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isFinite(calendarCheck.getTime()) ||
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  let offsetMs = 0;
  if (match[8] !== undefined && match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return null;
    const sign = match[8] === '+' ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * MINUTE_MS;
  }

  const ms = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'));
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

/** Clamps arbitrary runtime counts to finite safe non-negative integers. */
export function safeNonNegativeInt(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(raw));
}

/** Formats a validated notice confirmation timestamp, returning null on invalid input or formatter error. */
export function formatConfirmedTime(
  raw: string | null | undefined,
  formatDateTime: (value: string) => string,
): string | null {
  if (parseStrictIsoMs(raw) === null || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  try {
    const formatted = formatDateTime(trimmed);
    if (typeof formatted !== 'string') return null;
    const cleaned = formatted.trim();
    if (cleaned === '' || cleaned === 'Invalid Date') return null;
    return cleaned;
  } catch {
    return null;
  }
}

function resolveOrgScope(orgData: unknown): string {
  if (!orgData || typeof orgData !== 'object') return '';
  const record = orgData as { orgId?: unknown; slug?: unknown; id?: unknown };
  const raw =
    typeof record.orgId === 'string' && record.orgId.trim() !== ''
      ? record.orgId
      : typeof record.slug === 'string' && record.slug.trim() !== ''
        ? record.slug
        : typeof record.id === 'string' && record.id.trim() !== ''
          ? record.id
          : '';
  return raw.trim();
}

// A session still waiting for the recorder's click on the notice counts as active whatever its capture says: while the notice is not confirmed the kernel refuses the bot's pieces, a refused piece renews no
// heartbeat, and the capture reads as lapsed after 90 seconds (#7106). The card keeps reading its status, so the click that ends the wait is shown as soon as it is made.
// The wait is bounded: a bot that died before the click leaves the session claimed and unconfirmed, and the card must not read it for as long as it is open. After NOTICE_WAIT_POLL_MS from the claim the card
// stops polling on its own (the confirm button still works and reads the status again when it is clicked).
export const NOTICE_WAIT_POLL_MS = BOT_NOTICE_WAIT_POLL_MS;
export function botActive(status: BotStatus, now: number = Date.now()): boolean {
  if (!status || typeof status !== 'object') return false;
  const session = status.session;
  if (status.enabled !== true || !session || typeof session !== 'object') return false;
  if (session.status === 'waiting') return true;
  if (session.status !== 'claimed') return false;
  if (session.captureOpen === true) return true;
  const hasNoticeConfirmed =
    typeof session.noticeConfirmedAt === 'string'
      ? session.noticeConfirmedAt.trim() !== ''
      : session.noticeConfirmedAt !== null && session.noticeConfirmedAt !== undefined;
  if (hasNoticeConfirmed) return false;
  if (typeof now !== 'number' || !Number.isFinite(now)) return false;
  const claimedAt = parseStrictIsoMs(session.claimedAt);
  return claimedAt !== null && now - claimedAt < NOTICE_WAIT_POLL_MS;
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
  contextKey: string;
  meetingId: string;
  chunksDiscarded: number;
  liveLinesDeleted: number;
}

interface ScopedActionError {
  contextKey: string;
  error: unknown;
}

interface BotActionVars {
  meetingId: string;
  contextKey: string;
  epoch: number;
}

function BotCardContent({ meetingId, meetingLanguage }: { meetingId: string; meetingLanguage: string }) {
  const t = useTranslations('meetings.bot');
  const f = useFormat();
  const titleId = useId();
  // Subscribe to cached org scope without issuing an extra RPC call so tests that only seed meetings.bot.status still work.
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const orgScope = resolveOrgScope(orgQuery.data);
  const contextKey = `${orgScope}:${meetingId}`;

  const mountedRef = useRef(true);
  const contextEpochRef = useRef(0);
  const activeMeetingIdRef = useRef(meetingId);
  const activeContextKeyRef = useRef(contextKey);
  const prevContextKeyRef = useRef(contextKey);
  const confirmInFlightRef = useRef(false);
  const stopInFlightRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const [actionError, setActionError] = useState<ScopedActionError | null>(null);
  const [stoppedSummary, setStoppedSummary] = useState<BotStoppedSummary | null>(null);

  const isActiveContext = (vars: BotActionVars): boolean =>
    mountedRef.current &&
    contextEpochRef.current === vars.epoch &&
    activeContextKeyRef.current === vars.contextKey &&
    activeMeetingIdRef.current === vars.meetingId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      contextEpochRef.current += 1;
      confirmInFlightRef.current = false;
      stopInFlightRef.current = false;
      refreshInFlightRef.current = false;
    };
  }, []);

  const status = useQuery({
    ...orpc.meetings.bot.status.queryOptions({ input: { meetingId } }),
    refetchInterval: (q) => (q.state.data && botActive(q.state.data) ? BOT_POLL_MS : false),
  });

  const invalidate = (targetMeetingId: string) => {
    void queryClient.invalidateQueries({
      queryKey: orpc.meetings.bot.status.key({ input: { meetingId: targetMeetingId } }),
    });
    void queryClient.invalidateQueries({
      queryKey: orpc.meetings.liveStatus.key({ input: { meetingId: targetMeetingId } }),
    });
    void queryClient.invalidateQueries({
      queryKey: orpc.meetings.get.key({ input: { meetingId: targetMeetingId } }),
    });
  };

  const confirmNotice = useMutation({
    mutationFn: ({ meetingId: targetMeetingId }: BotActionVars) =>
      orpc.meetings.bot.confirmNotice.call({ meetingId: targetMeetingId, confirmed: true }),
    onSuccess: (_result, vars) => {
      if (!isActiveContext(vars)) return;
      invalidate(vars.meetingId);
    },
    onError: (err, vars) => {
      if (!isActiveContext(vars)) return;
      setActionError({ contextKey: vars.contextKey, error: err ?? new Error('Confirm notice failed') });
    },
    onSettled: (_result, _err, vars) => {
      if (
        vars.epoch === contextEpochRef.current &&
        vars.contextKey === activeContextKeyRef.current &&
        vars.meetingId === activeMeetingIdRef.current
      ) {
        confirmInFlightRef.current = false;
      }
    },
  });

  const stopBot = useMutation({
    mutationFn: ({ meetingId: targetMeetingId }: BotActionVars) =>
      orpc.meetings.bot.stop.call({ meetingId: targetMeetingId }),
    onSuccess: (result, vars) => {
      if (!isActiveContext(vars)) return;
      if (result?.stopped) {
        setStoppedSummary({
          contextKey: vars.contextKey,
          meetingId: vars.meetingId,
          chunksDiscarded: safeNonNegativeInt(result.chunksDiscarded),
          liveLinesDeleted: safeNonNegativeInt(result.liveLinesDeleted),
        });
      }
      invalidate(vars.meetingId);
    },
    onError: (err, vars) => {
      if (!isActiveContext(vars)) return;
      setActionError({ contextKey: vars.contextKey, error: err ?? new Error('Stop bot failed') });
    },
    onSettled: (_result, _err, vars) => {
      if (
        vars.epoch === contextEpochRef.current &&
        vars.contextKey === activeContextKeyRef.current &&
        vars.meetingId === activeMeetingIdRef.current
      ) {
        stopInFlightRef.current = false;
      }
    },
  });

  const confirmResetRef = useRef(confirmNotice.reset);
  const stopResetRef = useRef(stopBot.reset);

  useIsomorphicLayoutEffect(() => {
    confirmResetRef.current = confirmNotice.reset;
  }, [confirmNotice.reset]);

  useIsomorphicLayoutEffect(() => {
    stopResetRef.current = stopBot.reset;
  }, [stopBot.reset]);

  useIsomorphicLayoutEffect(() => {
    activeMeetingIdRef.current = meetingId;
    activeContextKeyRef.current = contextKey;
    if (prevContextKeyRef.current !== contextKey) {
      prevContextKeyRef.current = contextKey;
      contextEpochRef.current += 1;
      confirmInFlightRef.current = false;
      stopInFlightRef.current = false;
      refreshInFlightRef.current = false;
      setActionError(null);
      setStoppedSummary(null);
      confirmResetRef.current();
      stopResetRef.current();
    }
  }, [contextKey, meetingId]);

  const data = status.data;
  if (!data || typeof data !== 'object' || data.enabled !== true || !data.session || typeof data.session !== 'object') {
    return null;
  }

  const session = data.session;
  const confirmPending =
    confirmNotice.isPending &&
    confirmNotice.variables?.meetingId === meetingId &&
    confirmNotice.variables?.contextKey === contextKey;
  const stopPending =
    stopBot.isPending &&
    stopBot.variables?.meetingId === meetingId &&
    stopBot.variables?.contextKey === contextKey;
  const anyMutating = confirmPending || stopPending;
  const isBusy = anyMutating || status.isFetching;

  const visibleActionError = actionError !== null && actionError.contextKey === contextKey ? actionError.error : null;
  const error = visibleActionError ?? status.error;
  const badgeLabel =
    session.status === 'ended' && session.captureLost
      ? t('states.lost')
      : session.status === 'waiting'
        ? t('states.waiting')
        : session.status === 'claimed'
          ? t('states.claimed')
          : t('states.ended');
  const chunkCount = safeNonNegativeInt(session.chunkCount);
  const showStopButton = session.status !== 'ended' || chunkCount > 0 || session.captureOpen === true;
  const noticeWaitLapsed = isNoticeWaitPollLapsed(data);
  const hasNoticeConfirmed =
    typeof session.noticeConfirmedAt === 'string' && session.noticeConfirmedAt.trim() !== '';
  const confirmedTime = hasNoticeConfirmed ? formatConfirmedTime(session.noticeConfirmedAt, f.dateTime) : null;
  const visibleStoppedSummary =
    stoppedSummary !== null && stoppedSummary.contextKey === contextKey && stoppedSummary.meetingId === meetingId
      ? stoppedSummary
      : null;

  const handleConfirmNotice = () => {
    if (
      !mountedRef.current ||
      confirmInFlightRef.current ||
      stopInFlightRef.current ||
      anyMutating ||
      activeContextKeyRef.current !== contextKey ||
      activeMeetingIdRef.current !== meetingId
    ) {
      return;
    }
    const epoch = contextEpochRef.current;
    const targetContextKey = activeContextKeyRef.current;
    const targetMeetingId = activeMeetingIdRef.current;
    confirmInFlightRef.current = true;
    stopBot.reset();
    confirmNotice.reset();
    setActionError(null);
    setStoppedSummary(null);
    confirmNotice.mutate({ meetingId: targetMeetingId, contextKey: targetContextKey, epoch });
  };

  const handleStopBot = () => {
    if (
      !mountedRef.current ||
      confirmInFlightRef.current ||
      stopInFlightRef.current ||
      anyMutating ||
      activeContextKeyRef.current !== contextKey ||
      activeMeetingIdRef.current !== meetingId
    ) {
      return;
    }
    const epoch = contextEpochRef.current;
    const targetContextKey = activeContextKeyRef.current;
    const targetMeetingId = activeMeetingIdRef.current;
    stopInFlightRef.current = true;
    confirmNotice.reset();
    stopBot.reset();
    setActionError(null);
    setStoppedSummary(null);
    stopBot.mutate({ meetingId: targetMeetingId, contextKey: targetContextKey, epoch });
  };

  const handleRefreshStatus = () => {
    if (
      !mountedRef.current ||
      refreshInFlightRef.current ||
      confirmInFlightRef.current ||
      stopInFlightRef.current ||
      anyMutating ||
      status.isFetching ||
      activeContextKeyRef.current !== contextKey ||
      activeMeetingIdRef.current !== meetingId
    ) {
      return;
    }
    const epoch = contextEpochRef.current;
    const targetContextKey = activeContextKeyRef.current;
    const targetMeetingId = activeMeetingIdRef.current;
    refreshInFlightRef.current = true;
    confirmNotice.reset();
    stopBot.reset();
    setActionError(null);

    let refetchPromise: Promise<unknown>;
    try {
      refetchPromise = Promise.resolve(status.refetch());
    } catch (err: unknown) {
      if (isActiveContext({ meetingId: targetMeetingId, contextKey: targetContextKey, epoch })) {
        setActionError({ contextKey: targetContextKey, error: err ?? new Error('Refresh failed') });
      }
      if (
        contextEpochRef.current === epoch &&
        activeContextKeyRef.current === targetContextKey &&
        activeMeetingIdRef.current === targetMeetingId
      ) {
        refreshInFlightRef.current = false;
      }
      return;
    }

    void refetchPromise
      .then(
        () => undefined,
        (err: unknown) => {
          if (!isActiveContext({ meetingId: targetMeetingId, contextKey: targetContextKey, epoch })) return;
          setActionError({ contextKey: targetContextKey, error: err ?? new Error('Refresh failed') });
        },
      )
      .finally(() => {
        if (
          contextEpochRef.current === epoch &&
          activeContextKeyRef.current === targetContextKey &&
          activeMeetingIdRef.current === targetMeetingId
        ) {
          refreshInFlightRef.current = false;
        }
      });
  };

  return (
    <Card
      data-testid="meeting-bot-card"
      role="region"
      aria-labelledby={titleId}
      {...(isBusy ? { 'aria-busy': true } : {})}
    >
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
            disabled={status.isFetching || anyMutating}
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
          {hasNoticeConfirmed ? (
            <div role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="meeting-bot-notice-confirmed">
              {t('noticeConfirmedAt', { time: confirmedTime ?? FALLBACK_CONFIRMED_TIME })}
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
                loading={confirmPending}
                disabled={anyMutating}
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
            <span className="text-xs text-muted-foreground">{t('chunkCount', { count: String(chunkCount) })}</span>
            <ConfirmDialog
              render={
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className={`${TOUCH_BUTTON} max-md:min-h-11`}
                  loading={stopPending}
                  disabled={anyMutating}
                  data-testid="meeting-bot-stop"
                />
              }
              disabled={anyMutating}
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
