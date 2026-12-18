// SPDX-License-Identifier: AGPL-3.0-only
// "Kết nối nền tảng họp" in Settings (meetings integrations C1, #3173): the member's own meeting platform connections, when each was last listed, a refresh, a disconnect that asks first,
// and the connect button of each provider this deployment offers: the offline sandbox where the deployment's test channels are on, and Google Meet, Zoom (C3, #3175) and Microsoft Teams (C4, #3176) where the
// deployment has its own app. Ludy only lists recordings through a connection; the import is a click on the Meetings tab. The core works with AI off: no model is called here.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingPlatformConnectProvider, MeetingPlatformConnectionView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { MEETINGS_TEAMS_GUIDE, errorKey } from '../lib/meeting-platform.ts';
import {
  refreshActiveConnectionsSequentially,
  summarizePlatformConnections,
} from '../lib/meeting-integrations-workbench.ts';
import { adminConsentLink, rememberAdminLink } from '../lib/calendar-oauth.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { meetingsInstalled } from './linked-meetings.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

const refreshAll = () => queryClient.invalidateQueries({ queryKey: orpc.meetingPlatform.key() });

// What a disconnect does, said before it is done. Microsoft has no endpoint to revoke the access (Google and Zoom have), so for Teams the member is told to also remove the app in their Microsoft account.
export function DisconnectAsk({ provider, name, id }: { provider: string; name: string; id?: string | undefined }) {
  const t = useTranslations('meetings.platform.settings');
  return (
    <div id={id} className="mt-2 space-y-1 text-xs text-muted-foreground" data-testid="meeting-platform-disconnect-ask">
      <p>{t('disconnectAsk', { name })}</p>
      {provider === 'microsoft_teams' && <p data-testid="meeting-platform-disconnect-teams">{t('disconnectTeams')}</p>}
    </div>
  );
}

function ConnectionRow({
  connection,
  onClearParentFeedback,
}: {
  connection: MeetingPlatformConnectionView;
  onClearParentFeedback?: () => void;
}) {
  const t = useTranslations('meetings.platform.settings');
  const tp = useTranslations('meetings.platform');
  const f = useFormat();
  const [confirm, setConfirm] = useState(false);
  const askId = useId();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useMutation({
    mutationFn: () => orpc.meetingPlatform.refresh.call({ connectionId: connection.id }),
    onSuccess: async () => {
      if (mountedRef.current) toast(t('refreshed'), 'success');
      await refreshAll();
    },
  });
  // The server refuses while a download from this connection is in flight (MEETING_PLATFORM_BUSY); the error catalog words it.
  const disconnect = useMutation({
    // The connection's recording rows go with it, so the empty meetings its failed tries left are cleaned first, by the same rule as a retry; that step is best effort and never blocks the disconnect.
    mutationFn: async () => {
      await orpc.meetings.importDiscardEmpty.call({ connectionId: connection.id }).catch(() => undefined);
      return orpc.meetingPlatform.disconnect.call({ connectionId: connection.id });
    },
    onSuccess: async () => {
      if (mountedRef.current) setConfirm(false);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
      await refreshAll();
    },
  });

  const cancelConfirm = () => {
    disconnect.reset();
    refresh.reset();
    onClearParentFeedback?.();
    setConfirm(false);
  };

  const cancelConfirmRef = useRef(cancelConfirm);
  cancelConfirmRef.current = cancelConfirm;

  useEffect(() => {
    if (!confirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !disconnect.isPending) {
        event.preventDefault();
        event.stopPropagation();
        cancelConfirmRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [confirm, disconnect.isPending]);

  const name = `${tp(`provider.${connection.provider}`)}: ${connection.displayName}`;
  const expired = connection.status === 'expired';
  return (
    <li className="py-3 text-sm" data-testid="meeting-platform-connection">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-2 font-medium text-foreground">
            <span className="min-w-0 break-words">{name}</span>
            <Badge variant={expired ? 'destructive' : 'secondary'}>{expired ? t('statusExpired') : t('statusActive')}</Badge>
          </p>
          <p className="text-xs text-subtle-foreground">{connection.lastSyncedAt ? t('lastListed', { time: f.dateTime(connection.lastSyncedAt) }) : t('neverListed')}</p>
          {connection.statusReason && (
            <p className="text-xs text-destructive" data-testid="meeting-platform-reason">
              {t('reason', { reason: tp(`errors.${errorKey(connection.statusReason)}`) })}
            </p>
          )}
        </div>
        {confirm ? (
          <div
            className="flex shrink-0 flex-wrap gap-2"
            role="alertdialog"
            aria-label={t('disconnectOf', { name })}
            aria-describedby={askId}
            data-testid="meeting-platform-confirm"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !event.nativeEvent?.isComposing && !disconnect.isPending) {
                event.preventDefault();
                event.stopPropagation();
                cancelConfirm();
              }
            }}
          >
            <Button
              size="sm"
              variant="destructive"
              className="max-md:min-h-11"
              loading={disconnect.isPending}
              disabled={disconnect.isPending}
              onClick={() => {
                refresh.reset();
                disconnect.reset();
                onClearParentFeedback?.();
                disconnect.mutate();
              }}
            >
              {t('disconnectYes')}
            </Button>
            <Button size="sm" variant="outline" className="max-md:min-h-11" disabled={disconnect.isPending} onClick={cancelConfirm}>
              {t('disconnectNo')}
            </Button>
          </div>
        ) : (
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={refresh.isPending}
              disabled={refresh.isPending}
              aria-label={t('refreshOf', { name })}
              onClick={() => {
                disconnect.reset();
                refresh.reset();
                onClearParentFeedback?.();
                refresh.mutate();
              }}
            >
              {t('refresh')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              aria-label={t('disconnectOf', { name })}
              onClick={() => {
                refresh.reset();
                disconnect.reset();
                onClearParentFeedback?.();
                setConfirm(true);
              }}
            >
              {t('disconnect')}
            </Button>
          </div>
        )}
      </div>
      {confirm && <DisconnectAsk id={askId} provider={connection.provider} name={name} />}
      {refresh.error && <ErrorText>{errorMessage(refresh.error)}</ErrorText>}
      {disconnect.error && <ErrorText>{errorMessage(disconnect.error)}</ErrorText>}
    </li>
  );
}

export function MeetingPlatforms({ canConnect }: { canConnect: boolean }) {
  const t = useTranslations('meetings.platform.settings');
  const on = meetingsInstalled();
  const mountedRef = useRef(true);
  const refreshAllInFlightRef = useRef(false);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [batchRefreshStatus, setBatchRefreshStatus] = useState<{ succeeded: number; failed: number } | null>(null);
  const [batchRefreshError, setBatchRefreshError] = useState<unknown>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const connections = useQuery({ ...orpc.meetingPlatform.connections.queryOptions(), enabled: on });
  const connectSandbox = useMutation({
    mutationFn: () => orpc.meetingPlatform.connectSandbox.call({}),
    onSuccess: async () => {
      if (mountedRef.current) toast(t('connectedToast'), 'success');
      await refreshAll();
    },
  });
  // The platforms with a connect dialog this deployment can finish (the app credentials and a credential key are set); empty hides the buttons.
  const providers = useQuery({ ...orpc.meetingPlatform.providers.queryOptions(), enabled: on && canConnect });
  const start = useMutation({
    mutationFn: (provider: MeetingPlatformConnectProvider) => client.meetingPlatform.connectStart({ provider }),
    onSuccess: (attempt) => {
      if (!mountedRef.current) return;
      // The org the screen is showing: the platform sends the browser back to one address for every org.
      const slug = getCurrentOrg();
      if (slug) rememberOAuthAttempt(attempt.state, slug);
      // A Microsoft tenant may need its administrator's consent: the address for them is kept with the attempt, so the return page can show it. Null for any other platform's address.
      const adminLink = adminConsentLink(attempt.authorizeUrl);
      if (adminLink) rememberAdminLink(attempt.state, adminLink);
      window.location.assign(attempt.authorizeUrl);
    },
  });

  if (!on) return null;
  const offeredGoogle = canConnect && (providers.data ?? []).includes('google_meet');
  const offeredZoom = canConnect && (providers.data ?? []).includes('zoom');
  const offeredTeams = canConnect && (providers.data ?? []).includes('microsoft_teams');
  // The offline test platform is offered only where the deployment turned its test channels on (the same switch as the channels screen).
  const sandbox = getConfig().channels?.sandbox ?? false;
  // A test connection left from a build with the test channels on is hidden where they are off, so an owner never sees one (ST-4).
  const rows = (connections.data ?? []).filter((c) => sandbox || c.provider !== 'sandbox');
  const offerSandbox = canConnect && sandbox && !rows.some((c) => c.provider === 'sandbox');
  const health = summarizePlatformConnections(rows);

  const clearParentFeedback = () => {
    connectSandbox.reset();
    start.reset();
    setBatchRefreshError(null);
    setBatchRefreshStatus(null);
  };

  const handleRefreshAllActive = async () => {
    if (!canConnect || refreshAllInFlightRef.current || health.activeConnectionIds.length === 0) return;
    clearParentFeedback();
    refreshAllInFlightRef.current = true;
    setRefreshingAll(true);
    try {
      const summary = await refreshActiveConnectionsSequentially(
        health.activeConnectionIds,
        (connectionId) => orpc.meetingPlatform.refresh.call({ connectionId }),
        () => mountedRef.current,
      );
      if (!mountedRef.current) return;
      setBatchRefreshStatus({ succeeded: summary.succeeded, failed: summary.failed });
      if (summary.firstError !== null && summary.firstError !== undefined) {
        setBatchRefreshError(summary.firstError);
      }
      if (summary.succeeded > 0) {
        toast(t('refreshed'), 'success');
        await refreshAll();
      }
    } finally {
      refreshAllInFlightRef.current = false;
      if (mountedRef.current) setRefreshingAll(false);
    }
  };

  const handleConnectProvider = (provider: MeetingPlatformConnectProvider) => {
    clearParentFeedback();
    start.mutate(provider);
  };

  return (
    <Card className="block space-y-3 p-4" data-testid="meeting-platforms">
      <div className="flex items-center gap-1.5">
        <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
        <InfoPopover label={t('title')} side="bottom" align="start">
          {t('introInfo')}
        </InfoPopover>
      </div>
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      {connections.isPending && !connections.error && (
        <div data-testid="meeting-platforms-loading" aria-label={t('loading')}>
          <RowsSkeleton rows={2} />
        </div>
      )}
      {connections.error && <ErrorText>{errorMessage(connections.error)}</ErrorText>}
      {connections.data && rows.length === 0 && (
        <p className="text-sm text-muted-foreground" data-testid="meeting-platforms-empty">
          {t('none')}
        </p>
      )}
      {rows.length > 0 && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs" data-testid="meeting-platforms-health">
            <span role="status" aria-live="polite" className="text-muted-foreground" data-testid="meeting-platforms-health-text">
              {health.expired > 0
                ? t('workbench.healthSummary', { active: String(health.active), expired: String(health.expired) })
                : t('workbench.healthAllActive', { active: String(health.active) })}
            </span>
            {canConnect && health.activeConnectionIds.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                loading={refreshingAll}
                disabled={refreshingAll}
                onClick={() => void handleRefreshAllActive()}
                data-testid="meeting-platforms-refresh-all"
              >
                {t('workbench.refreshAllActive')}
              </Button>
            )}
          </div>
          {batchRefreshStatus && (
            <p role="status" aria-live="polite" className="text-xs text-subtle-foreground" data-testid="meeting-platforms-refresh-all-status">
              {batchRefreshStatus.failed > 0
                ? t('workbench.refreshAllPartial', {
                    succeeded: String(batchRefreshStatus.succeeded),
                    failed: String(batchRefreshStatus.failed),
                  })
                : t('workbench.refreshAllDone', { count: String(batchRefreshStatus.succeeded) })}
            </p>
          )}
          {batchRefreshError !== null && batchRefreshError !== undefined && <ErrorText>{errorMessage(batchRefreshError)}</ErrorText>}
          <ul className="divide-y">
            {rows.map((c) => (
              <ConnectionRow key={c.id} connection={c} onClearParentFeedback={clearParentFeedback} />
            ))}
          </ul>
        </>
      )}
      {offerSandbox && (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={connectSandbox.isPending}
            disabled={connectSandbox.isPending}
            onClick={() => {
              clearParentFeedback();
              connectSandbox.mutate();
            }}
            data-testid="meeting-platform-connect-sandbox"
          >
            {t('connectSandbox')}
          </Button>
        </div>
      )}
      {connectSandbox.error && <ErrorText>{errorMessage(connectSandbox.error)}</ErrorText>}
      {offeredGoogle && (
        <div className="space-y-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={start.isPending && start.variables === 'google_meet'}
            disabled={start.isPending}
            onClick={() => handleConnectProvider('google_meet')}
            data-testid="meeting-platform-connect-google"
          >
            {t('connectGoogle')}
          </Button>
          <div className="flex items-center gap-1">
            <p className="text-xs text-subtle-foreground" data-testid="meeting-platform-google-note">
              {t('googleNote')}
            </p>
            <InfoPopover label={t('connectGoogle')} side="top" align="start">
              {t('googleNoteInfo')}
            </InfoPopover>
          </div>
        </div>
      )}
      {offeredZoom && (
        <div className="space-y-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={start.isPending && start.variables === 'zoom'}
            disabled={start.isPending}
            onClick={() => handleConnectProvider('zoom')}
            data-testid="meeting-platform-connect-zoom"
          >
            {t('connectZoom')}
          </Button>
          <div className="flex items-center gap-1">
            <p className="text-xs text-subtle-foreground" data-testid="meeting-platform-zoom-note">
              {t('zoomNote')}
            </p>
            <InfoPopover label={t('connectZoom')} side="top" align="start">
              {t('zoomNoteInfo')}
            </InfoPopover>
          </div>
        </div>
      )}
      {offeredTeams && (
        <div className="space-y-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={start.isPending && start.variables === 'microsoft_teams'}
            disabled={start.isPending}
            onClick={() => handleConnectProvider('microsoft_teams')}
            data-testid="meeting-platform-connect-teams"
          >
            {t('connectTeams')}
          </Button>
          <div className="flex items-center gap-1">
            <p className="text-xs text-subtle-foreground" data-testid="meeting-platform-teams-note">
              {t('teamsNote')}
            </p>
            <InfoPopover label={t('connectTeams')} side="top" align="start">
              {t('teamsNoteInfo')}
            </InfoPopover>
          </div>
          <div className="flex items-center gap-1">
            <p className="text-xs text-subtle-foreground" data-testid="meeting-platform-teams-cost">
              {t('teamsCost')}
            </p>
            <InfoPopover label={t('teamsGuide')} side="top" align="start">
              {t('teamsCostInfo')}
            </InfoPopover>
          </div>
          <a
            href={MEETINGS_TEAMS_GUIDE}
            target="_blank"
            rel="noreferrer"
            className={`${PHONE_TARGET} text-xs font-medium text-primary hover:underline`}
            data-testid="meeting-platform-teams-guide"
          >
            {t('teamsGuide')}
          </a>
        </div>
      )}
      {start.error && <ErrorText>{errorMessage(start.error)}</ErrorText>}
    </Card>
  );
}
