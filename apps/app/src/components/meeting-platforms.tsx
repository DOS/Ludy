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
import { ClientError } from '../lib/errors.ts';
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

// Validates an OAuth authorize URL before redirecting: allows https:, or http: only for localhost/127.0.0.1 test origins,
// and rejects malformed strings, control characters, relative paths, non-HTTP(S) schemes, and embedded credentials.
export function parseSafeAuthorizeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || /\p{Cc}/u.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.hostname === '') return null;
  if (parsed.protocol === 'https:') return parsed.toString();
  if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
    return parsed.toString();
  }
  return null;
}

// Formats a connection's lastSyncedAt timestamp safely, returning null on invalid dates or formatter failures so the row degrades to "Not listed yet".
export function formatLastSyncedAt(
  value: string | null | undefined,
  formatDateTime: (raw: string) => string,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  const isoDateMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s]|$)/.exec(trimmed);
  if (isoDateMatch) {
    const year = Number(isoDateMatch[1]);
    const month = Number(isoDateMatch[2]);
    const day = Number(isoDateMatch[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
      return null;
    }
  }
  if (!Number.isFinite(Date.parse(trimmed))) return null;
  try {
    const formatted = formatDateTime(trimmed);
    if (typeof formatted !== 'string' || formatted.trim() === '' || formatted === 'Invalid Date') return null;
    return formatted;
  } catch {
    return null;
  }
}

interface OrgScopedMutationVars {
  orgSlug: string | null;
  seq: number;
}

interface ConnectStartVars extends OrgScopedMutationVars {
  provider: MeetingPlatformConnectProvider;
}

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
  refreshingAll,
  onRowActionChange,
  onClearParentFeedback,
}: {
  connection: MeetingPlatformConnectionView;
  refreshingAll: boolean;
  onRowActionChange?: ((opKey: string, active: boolean) => void) | undefined;
  onClearParentFeedback?: (() => void) | undefined;
}) {
  const t = useTranslations('meetings.platform.settings');
  const tp = useTranslations('meetings.platform');
  const f = useFormat();
  const currentOrg = getCurrentOrg();
  const [confirm, setConfirm] = useState(false);
  const askId = useId();
  const mountedRef = useRef(true);
  const prevOrgRef = useRef<string | null>(currentOrg);
  const refreshSeqRef = useRef(0);
  const refreshActiveSeqRef = useRef<number | null>(null);
  const disconnectSeqRef = useRef(0);
  const disconnectActiveSeqRef = useRef<number | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const disconnectTriggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusOnCloseRef = useRef(false);
  const onRowActionChangeRef = useRef(onRowActionChange);
  onRowActionChangeRef.current = onRowActionChange;

  useEffect(() => {
    mountedRef.current = true;
    const connectionId = connection.id;
    return () => {
      mountedRef.current = false;
      if (refreshActiveSeqRef.current !== null) {
        onRowActionChangeRef.current?.(`refresh:${connectionId}:${refreshActiveSeqRef.current}`, false);
      }
      if (disconnectActiveSeqRef.current !== null) {
        onRowActionChangeRef.current?.(`disconnect:${connectionId}:${disconnectActiveSeqRef.current}`, false);
      }
    };
  }, [connection.id]);

  const refresh = useMutation({
    mutationFn: (_vars: OrgScopedMutationVars) => orpc.meetingPlatform.refresh.call({ connectionId: connection.id }),
    onSuccess: async (_data, vars) => {
      if (getCurrentOrg() !== vars.orgSlug) return;
      if (mountedRef.current && vars.seq === refreshActiveSeqRef.current) {
        toast(t('refreshed'), 'success');
      }
      await refreshAll();
    },
    onSettled: (_data, _error, vars) => {
      onRowActionChangeRef.current?.(`refresh:${connection.id}:${vars.seq}`, false);
      if (refreshActiveSeqRef.current === vars.seq) {
        refreshActiveSeqRef.current = null;
      }
    },
  });
  // The server refuses while a download from this connection is in flight (MEETING_PLATFORM_BUSY); the error catalog words it.
  const disconnect = useMutation({
    // The connection's recording rows go with it, so the empty meetings its failed tries left are cleaned first, by the same rule as a retry; that step is best effort and never blocks the disconnect.
    mutationFn: async (vars: OrgScopedMutationVars) => {
      await orpc.meetings.importDiscardEmpty.call({ connectionId: connection.id }).catch(() => undefined);
      if (getCurrentOrg() !== vars.orgSlug) return undefined;
      return orpc.meetingPlatform.disconnect.call({ connectionId: connection.id });
    },
    onSuccess: async (_data, vars) => {
      if (getCurrentOrg() !== vars.orgSlug) return;
      if (mountedRef.current && vars.seq === disconnectActiveSeqRef.current) {
        restoreFocusOnCloseRef.current = false;
        setConfirm(false);
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
      await refreshAll();
    },
    onSettled: (_data, _error, vars) => {
      onRowActionChangeRef.current?.(`disconnect:${connection.id}:${vars.seq}`, false);
      if (disconnectActiveSeqRef.current === vars.seq) {
        disconnectActiveSeqRef.current = null;
      }
    },
  });

  const refreshResetRef = useRef(refresh.reset);
  refreshResetRef.current = refresh.reset;
  const disconnectResetRef = useRef(disconnect.reset);
  disconnectResetRef.current = disconnect.reset;

  useEffect(() => {
    if (prevOrgRef.current === currentOrg) return;
    prevOrgRef.current = currentOrg;
    refreshActiveSeqRef.current = null;
    disconnectActiveSeqRef.current = null;
    refreshResetRef.current();
    disconnectResetRef.current();
    restoreFocusOnCloseRef.current = false;
    setConfirm(false);
  }, [currentOrg]);

  useEffect(() => {
    if (confirm) {
      cancelButtonRef.current?.focus();
    } else if (restoreFocusOnCloseRef.current) {
      restoreFocusOnCloseRef.current = false;
      disconnectTriggerRef.current?.focus();
    }
  }, [confirm]);

  const rowBusy = refresh.isPending || disconnect.isPending || refreshingAll;
  const isRowActionLocked = () =>
    rowBusy || refreshActiveSeqRef.current !== null || disconnectActiveSeqRef.current !== null;

  const cancelConfirm = () => {
    if (disconnect.isPending || disconnectActiveSeqRef.current !== null) return;
    disconnect.reset();
    if (!refresh.isPending && refreshActiveSeqRef.current === null) refresh.reset();
    onClearParentFeedback?.();
    restoreFocusOnCloseRef.current = true;
    setConfirm(false);
  };

  const cancelConfirmRef = useRef(cancelConfirm);
  cancelConfirmRef.current = cancelConfirm;

  useEffect(() => {
    if (!confirm) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.isComposing &&
        !disconnect.isPending &&
        disconnectActiveSeqRef.current === null
      ) {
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
  const formattedLastSyncedAt = formatLastSyncedAt(connection.lastSyncedAt, (raw) => f.dateTime(raw));
  const refreshError = refresh.error && refresh.variables?.orgSlug === currentOrg ? refresh.error : null;
  const disconnectError = disconnect.error && disconnect.variables?.orgSlug === currentOrg ? disconnect.error : null;
  return (
    <li className="py-3 text-sm" data-testid="meeting-platform-connection">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="flex flex-wrap items-center gap-2 font-medium text-foreground">
            <span className="min-w-0 break-words">{name}</span>
            <Badge variant={expired ? 'destructive' : 'secondary'}>{expired ? t('statusExpired') : t('statusActive')}</Badge>
          </p>
          <p className="text-xs text-subtle-foreground">
            {formattedLastSyncedAt ? t('lastListed', { time: formattedLastSyncedAt }) : t('neverListed')}
          </p>
          {connection.statusReason && (
            <p className="text-xs text-destructive" data-testid="meeting-platform-reason">
              {t('reason', { reason: tp(`errors.${errorKey(connection.statusReason)}`) })}
            </p>
          )}
        </div>
        {confirm ? (
          <div
            key="confirm"
            className="flex shrink-0 flex-wrap gap-2"
            role="alertdialog"
            aria-label={t('disconnectOf', { name })}
            aria-describedby={askId}
            data-testid="meeting-platform-confirm"
            onKeyDown={(event) => {
              if (
                event.key === 'Escape' &&
                !event.nativeEvent?.isComposing &&
                !disconnect.isPending &&
                disconnectActiveSeqRef.current === null
              ) {
                event.preventDefault();
                event.stopPropagation();
                cancelConfirm();
              }
            }}
          >
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="max-md:min-h-11"
              loading={disconnect.isPending}
              disabled={rowBusy}
              onClick={() => {
                if (isRowActionLocked()) return;
                const capturedOrg = getCurrentOrg();
                const seq = disconnectSeqRef.current + 1;
                disconnectSeqRef.current = seq;
                disconnectActiveSeqRef.current = seq;
                onRowActionChangeRef.current?.(`disconnect:${connection.id}:${seq}`, true);
                refresh.reset();
                disconnect.reset();
                onClearParentFeedback?.();
                disconnect.mutate({ orgSlug: capturedOrg, seq });
              }}
            >
              {t('disconnectYes')}
            </Button>
            <Button
              ref={cancelButtonRef}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={disconnect.isPending}
              onClick={cancelConfirm}
            >
              {t('disconnectNo')}
            </Button>
          </div>
        ) : (
          <div key="actions" className="flex shrink-0 flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={refresh.isPending}
              disabled={rowBusy}
              aria-label={t('refreshOf', { name })}
              onClick={() => {
                if (isRowActionLocked()) return;
                const capturedOrg = getCurrentOrg();
                const seq = refreshSeqRef.current + 1;
                refreshSeqRef.current = seq;
                refreshActiveSeqRef.current = seq;
                onRowActionChangeRef.current?.(`refresh:${connection.id}:${seq}`, true);
                disconnect.reset();
                refresh.reset();
                onClearParentFeedback?.();
                refresh.mutate({ orgSlug: capturedOrg, seq });
              }}
            >
              {t('refresh')}
            </Button>
            <Button
              ref={disconnectTriggerRef}
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              disabled={rowBusy}
              aria-label={t('disconnectOf', { name })}
              onClick={() => {
                if (isRowActionLocked()) return;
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
      {refreshError !== null && <ErrorText>{errorMessage(refreshError)}</ErrorText>}
      {disconnectError !== null && <ErrorText>{errorMessage(disconnectError)}</ErrorText>}
    </li>
  );
}

export function MeetingPlatforms({ canConnect }: { canConnect: boolean }) {
  const t = useTranslations('meetings.platform.settings');
  const on = meetingsInstalled();
  const currentOrg = getCurrentOrg();
  const mountedRef = useRef(true);
  const prevOrgRef = useRef<string | null>(currentOrg);
  const refreshAllInFlightRef = useRef(false);
  const refreshAllRunIdRef = useRef(0);
  const activeRowOpsRef = useRef<Set<string>>(new Set());
  const startSeqRef = useRef(0);
  const startActiveSeqRef = useRef<number | null>(null);
  const connectSandboxSeqRef = useRef(0);
  const connectSandboxActiveSeqRef = useRef<number | null>(null);
  const [refreshingAll, setRefreshingAll] = useState(false);
  const [rowActionsInFlight, setRowActionsInFlight] = useState(0);
  const [batchRefreshStatus, setBatchRefreshStatus] = useState<{
    orgSlug: string | null;
    succeeded: number;
    failed: number;
  } | null>(null);
  const [batchRefreshError, setBatchRefreshError] = useState<{ orgSlug: string | null; error: unknown } | null>(null);
  const [startUrlError, setStartUrlError] = useState<{ orgSlug: string | null; error: ClientError } | null>(null);

  const handleRowActionChange = (opKey: string, active: boolean) => {
    const ops = activeRowOpsRef.current;
    const prevSize = ops.size;
    if (active) ops.add(opKey);
    else ops.delete(opKey);
    if (ops.size !== prevSize && mountedRef.current) {
      setRowActionsInFlight(ops.size);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const connections = useQuery({ ...orpc.meetingPlatform.connections.queryOptions(), enabled: on });
  const connectSandbox = useMutation({
    mutationFn: (_vars: OrgScopedMutationVars) => orpc.meetingPlatform.connectSandbox.call({}),
    onSuccess: async (_data, vars) => {
      if (getCurrentOrg() !== vars.orgSlug) return;
      if (mountedRef.current && vars.seq === connectSandboxActiveSeqRef.current) {
        toast(t('connectedToast'), 'success');
      }
      await refreshAll();
    },
    onSettled: (_data, _error, vars) => {
      if (connectSandboxActiveSeqRef.current === vars.seq) {
        connectSandboxActiveSeqRef.current = null;
      }
    },
  });
  // The platforms with a connect dialog this deployment can finish (the app credentials and a credential key are set); empty hides the buttons.
  const providers = useQuery({ ...orpc.meetingPlatform.providers.queryOptions(), enabled: on && canConnect });
  const start = useMutation({
    mutationFn: (vars: ConnectStartVars) => client.meetingPlatform.connectStart({ provider: vars.provider }),
    onSuccess: (attempt, vars) => {
      if (!mountedRef.current || vars.seq !== startActiveSeqRef.current || getCurrentOrg() !== vars.orgSlug) {
        return;
      }
      const safeUrl = parseSafeAuthorizeUrl(attempt?.authorizeUrl);
      const state = typeof attempt?.state === 'string' && attempt.state.trim() !== '' ? attempt.state : null;
      if (!safeUrl || !state || !vars.orgSlug) {
        setStartUrlError({ orgSlug: vars.orgSlug, error: new ClientError('common.error', (tr) => tr('common.error')) });
        return;
      }
      // The org captured when connect was started: the platform sends the browser back to one address for every org.
      rememberOAuthAttempt(state, vars.orgSlug);
      // A Microsoft tenant may need its administrator's consent: the address for them is kept with the attempt, so the return page can show it. Null for any other platform's address.
      const adminLink = adminConsentLink(safeUrl);
      if (adminLink) rememberAdminLink(state, adminLink);
      window.location.assign(safeUrl);
    },
    onSettled: (_data, _error, vars) => {
      if (startActiveSeqRef.current === vars.seq) {
        startActiveSeqRef.current = null;
      }
    },
  });

  const startResetRef = useRef(start.reset);
  startResetRef.current = start.reset;
  const connectSandboxResetRef = useRef(connectSandbox.reset);
  connectSandboxResetRef.current = connectSandbox.reset;

  useEffect(() => {
    if (prevOrgRef.current === currentOrg) return;
    prevOrgRef.current = currentOrg;
    refreshAllRunIdRef.current += 1;
    refreshAllInFlightRef.current = false;
    activeRowOpsRef.current.clear();
    setRefreshingAll(false);
    setRowActionsInFlight(0);
    setBatchRefreshStatus(null);
    setBatchRefreshError(null);
    startActiveSeqRef.current = null;
    startResetRef.current();
    setStartUrlError(null);
    connectSandboxActiveSeqRef.current = null;
    connectSandboxResetRef.current();
  }, [currentOrg]);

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
  const activeBatchStatus = batchRefreshStatus?.orgSlug === currentOrg ? batchRefreshStatus : null;
  const activeBatchError = batchRefreshError?.orgSlug === currentOrg ? batchRefreshError.error : null;
  const activeStartUrlError = startUrlError?.orgSlug === currentOrg ? startUrlError.error : null;
  const connectSandboxError =
    connectSandbox.error && connectSandbox.variables?.orgSlug === currentOrg ? connectSandbox.error : null;
  const startError =
    activeStartUrlError ?? (start.error && start.variables?.orgSlug === currentOrg ? start.error : null);

  const clearParentFeedback = () => {
    if (!connectSandbox.isPending && connectSandboxActiveSeqRef.current === null) connectSandbox.reset();
    if (!start.isPending && startActiveSeqRef.current === null) start.reset();
    setStartUrlError(null);
    setBatchRefreshError(null);
    setBatchRefreshStatus(null);
  };

  const handleRefreshAllActive = async () => {
    if (
      !canConnect ||
      refreshAllInFlightRef.current ||
      activeRowOpsRef.current.size > 0 ||
      health.activeConnectionIds.length === 0
    ) {
      return;
    }
    const capturedOrg = getCurrentOrg();
    const runId = refreshAllRunIdRef.current + 1;
    refreshAllRunIdRef.current = runId;
    const isCurrentRunActive = () =>
      mountedRef.current && refreshAllRunIdRef.current === runId && getCurrentOrg() === capturedOrg;
    clearParentFeedback();
    refreshAllInFlightRef.current = true;
    setRefreshingAll(true);
    try {
      const summary = await refreshActiveConnectionsSequentially(
        health.activeConnectionIds,
        (connectionId) => orpc.meetingPlatform.refresh.call({ connectionId }),
        isCurrentRunActive,
      );
      if (!isCurrentRunActive()) return;
      setBatchRefreshStatus({ orgSlug: capturedOrg, succeeded: summary.succeeded, failed: summary.failed });
      if (summary.firstError !== null && summary.firstError !== undefined) {
        setBatchRefreshError({ orgSlug: capturedOrg, error: summary.firstError });
      }
      if (summary.succeeded > 0) {
        toast(t('refreshed'), 'success');
        await refreshAll();
      }
    } finally {
      if (refreshAllRunIdRef.current === runId) {
        refreshAllInFlightRef.current = false;
        if (mountedRef.current) setRefreshingAll(false);
      }
    }
  };

  const handleConnectSandbox = () => {
    if (!canConnect || connectSandboxActiveSeqRef.current !== null || connectSandbox.isPending) return;
    const capturedOrg = getCurrentOrg();
    clearParentFeedback();
    const seq = connectSandboxSeqRef.current + 1;
    connectSandboxSeqRef.current = seq;
    connectSandboxActiveSeqRef.current = seq;
    connectSandbox.mutate({ orgSlug: capturedOrg, seq });
  };

  const handleConnectProvider = (provider: MeetingPlatformConnectProvider) => {
    if (!canConnect || startActiveSeqRef.current !== null || start.isPending) return;
    const capturedOrg = getCurrentOrg();
    clearParentFeedback();
    const seq = startSeqRef.current + 1;
    startSeqRef.current = seq;
    startActiveSeqRef.current = seq;
    start.mutate({ provider, orgSlug: capturedOrg, seq });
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
                disabled={refreshingAll || rowActionsInFlight > 0}
                onClick={() => void handleRefreshAllActive()}
                data-testid="meeting-platforms-refresh-all"
              >
                {t('workbench.refreshAllActive')}
              </Button>
            )}
          </div>
          {activeBatchStatus && (
            <p role="status" aria-live="polite" className="text-xs text-subtle-foreground" data-testid="meeting-platforms-refresh-all-status">
              {activeBatchStatus.failed > 0
                ? t('workbench.refreshAllPartial', {
                    succeeded: String(activeBatchStatus.succeeded),
                    failed: String(activeBatchStatus.failed),
                  })
                : t('workbench.refreshAllDone', { count: String(activeBatchStatus.succeeded) })}
            </p>
          )}
          {activeBatchError !== null && activeBatchError !== undefined && <ErrorText>{errorMessage(activeBatchError)}</ErrorText>}
          <ul className="divide-y">
            {rows.map((c) => (
              <ConnectionRow
                key={c.id}
                connection={c}
                refreshingAll={refreshingAll}
                onRowActionChange={handleRowActionChange}
                onClearParentFeedback={clearParentFeedback}
              />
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
            onClick={handleConnectSandbox}
            data-testid="meeting-platform-connect-sandbox"
          >
            {t('connectSandbox')}
          </Button>
        </div>
      )}
      {connectSandboxError !== null && <ErrorText>{errorMessage(connectSandboxError)}</ErrorText>}
      {offeredGoogle && (
        <div className="space-y-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            loading={start.isPending && start.variables?.provider === 'google_meet'}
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
            loading={start.isPending && start.variables?.provider === 'zoom'}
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
            loading={start.isPending && start.variables?.provider === 'microsoft_teams'}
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
      {startError !== null && <ErrorText>{errorMessage(startError)}</ErrorText>}
    </Card>
  );
}
