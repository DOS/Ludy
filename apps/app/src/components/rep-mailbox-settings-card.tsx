// SPDX-License-Identifier: AGPL-3.0-only
// CRM Wave J4 (#13111): Per-rep Sales Mailbox Sync settings card (Gmail, Microsoft 365, and local Sandbox).
// Mounted in Settings > Sales so every non-viewer sales rep can connect their own mailbox, configure their
// excluded-domain privacy fence and default visibility, trigger Sync Now, Pause/Resume, or One-Click Disconnect.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  RepMailboxConnectionView,
  RepMailboxProvider,
  RepMailboxVisibility,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { Empty, ErrorText, LoadError, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { rememberOAuthAttempt } from '../lib/oauth.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function parseExcludedEntries(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,;]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length > 0),
    ),
  );
}

function ConnectionRowCard({
  conn,
  canEdit,
  onMutated,
}: {
  conn: RepMailboxConnectionView;
  canEdit: boolean;
  onMutated: () => void;
}) {
  const t = useTranslations('repMailbox');
  const f = useFormat();
  const excludedId = useId();
  const visibilityId = useId();

  const [excludedText, setExcludedText] = useState(() => conn.excludedDomains.join('\n'));
  const [defaultVisibility, setDefaultVisibility] = useState<RepMailboxVisibility>(conn.defaultVisibility);
  const [notice, setNotice] = useState<string | null>(null);

  const syncNow = useMutation({
    mutationFn: () => client.crm.repMailbox.syncNow({ connectionId: conn.id }),
    onSuccess: () => {
      setNotice(t('syncQueued'));
      onMutated();
    },
  });

  const togglePaused = useMutation({
    mutationFn: (paused: boolean) => client.crm.repMailbox.setPaused({ connectionId: conn.id, paused }),
    onSuccess: () => {
      setNotice(null);
      onMutated();
    },
  });

  const saveSettings = useMutation({
    mutationFn: () =>
      client.crm.repMailbox.updateSettings({
        connectionId: conn.id,
        excludedDomains: parseExcludedEntries(excludedText),
        defaultVisibility,
      }),
    onSuccess: () => {
      setNotice(t('settingsSaved'));
      onMutated();
    },
  });

  const disconnect = useMutation({
    mutationFn: () => client.crm.repMailbox.disconnect({ connectionId: conn.id }),
    onSuccess: () => {
      setNotice(null);
      onMutated();
    },
  });

  const providerLabel = conn.provider === 'gmail' ? t('providerGmail') : t('providerOutlook');
  const statusLabel =
    conn.status === 'active'
      ? t('statusActive')
      : conn.status === 'paused'
        ? t('statusPaused')
        : conn.status === 'expired'
          ? t('statusExpired')
          : t('statusDisconnecting');

  const statusVariant = conn.status === 'active' ? 'secondary' : 'outline';
  const busy = syncNow.isPending || togglePaused.isPending || saveSettings.isPending || disconnect.isPending;
  const activeError = syncNow.error ?? togglePaused.error ?? saveSettings.error ?? disconnect.error;

  return (
    <div
      className="space-y-4 rounded-lg border border-border bg-card p-4"
      data-testid={`rep-mailbox-conn-${conn.provider}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground break-all">{conn.mailboxEmail}</span>
            <Badge variant="outline">{providerLabel}</Badge>
            <Badge variant={statusVariant}>{statusLabel}</Badge>
            {conn.sandboxMode && <Badge variant="secondary">{t('sandboxBadge')}</Badge>}
          </div>
          <p className="text-xs text-muted-foreground">
            {conn.lastSyncedAt ? t('lastSynced', { time: f.dateTime(conn.lastSyncedAt) }) : t('neverSynced')}
          </p>
          {conn.statusReason && <p className="text-xs text-destructive">{conn.statusReason}</p>}
        </div>

        {canEdit && conn.status !== 'disconnecting' && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={busy || conn.status !== 'active'}
              onClick={() => syncNow.mutate()}
              data-testid={`rep-mailbox-sync-${conn.provider}`}
            >
              {t('syncNow')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={busy || (conn.status !== 'active' && conn.status !== 'paused')}
              onClick={() => togglePaused.mutate(conn.status === 'active')}
              data-testid={`rep-mailbox-pause-${conn.provider}`}
            >
              {conn.status === 'paused' ? t('resume') : t('pause')}
            </Button>
            <ConfirmDialog
              title={t('disconnectConfirmTitle')}
              description={t('disconnectConfirmDesc', { email: conn.mailboxEmail })}
              confirm={t('disconnectConfirmAction')}
              destructive
              onConfirm={() => disconnect.mutate()}
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  className={`text-destructive hover:text-destructive ${PHONE_TARGET}`}
                  data-testid={`rep-mailbox-disconnect-${conn.provider}`}
                />
              }
            >
              {t('disconnect')}
            </ConfirmDialog>
          </div>
        )}
      </div>

      {canEdit && conn.status !== 'disconnecting' && (
        <div className="space-y-3 border-t border-border pt-3">
          <p className="text-xs font-medium text-foreground">{t('settingsHeading')}</p>

          <div className="space-y-1.5">
            <label htmlFor={excludedId} className="block text-xs font-medium text-muted-foreground">
              {t('excludedDomainsLabel')}
            </label>
            <Textarea
              id={excludedId}
              rows={3}
              value={excludedText}
              onChange={(e) => setExcludedText(e.target.value)}
              placeholder={t('excludedDomainsPlaceholder')}
              className="text-sm"
              data-testid={`rep-mailbox-excluded-${conn.provider}`}
            />
            <p className="text-xs text-muted-foreground">{t('excludedDomainsHint')}</p>
          </div>

          <div className="space-y-1.5">
            <label htmlFor={visibilityId} className="block text-xs font-medium text-muted-foreground">
              {t('defaultVisibilityLabel')}
            </label>
            <NativeSelect
              id={visibilityId}
              value={defaultVisibility}
              onChange={(e) => setDefaultVisibility(e.target.value as RepMailboxVisibility)}
              className="w-full max-w-xs"
              data-testid={`rep-mailbox-visibility-${conn.provider}`}
            >
              <NativeSelectOption value="shared_with_crm">{t('visibilityShared')}</NativeSelectOption>
              <NativeSelectOption value="private_to_rep">{t('visibilityPrivate')}</NativeSelectOption>
            </NativeSelect>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              disabled={busy}
              onClick={() => saveSettings.mutate()}
              data-testid={`rep-mailbox-save-${conn.provider}`}
            >
              {t('saveSettings')}
            </Button>
            {notice && <span className="text-xs text-muted-foreground">{notice}</span>}
          </div>
        </div>
      )}

      {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}
    </div>
  );
}

export function RepMailboxSettingsCard({
  slug,
  canEdit,
}: {
  slug: string;
  canEdit: boolean;
}) {
  const t = useTranslations('repMailbox');
  const listQuery = useQuery({
    ...orpc.crm.repMailbox.list.queryOptions({ input: {} }),
    enabled: canEdit,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.repMailbox.list.key() });
  };

  const startOAuth = useMutation({
    mutationFn: (provider: RepMailboxProvider) => client.crm.repMailbox.startOAuth({ provider }),
    onSuccess: (res) => {
      rememberOAuthAttempt(res.state, slug);
      window.location.assign(res.authorizeUrl);
    },
  });

  const connectSandbox = useMutation({
    mutationFn: (provider: RepMailboxProvider) => client.crm.repMailbox.connectSandbox({ provider }),
    onSuccess: () => refresh(),
  });

  const data = listQuery.data;
  const connectBusy = startOAuth.isPending || connectSandbox.isPending;
  const connectError = startOAuth.error ?? connectSandbox.error;

  return (
    <Card padding="md" className="block min-w-0 space-y-4" data-testid="rep-mailbox-settings-card">
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-foreground">{t('cardTitle')}</h3>
        <p className="text-sm text-muted-foreground">{t('cardDescription')}</p>
      </div>

      {!canEdit ? (
        <p className="text-xs text-muted-foreground">{t('viewerReadOnly')}</p>
      ) : listQuery.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : listQuery.error ? (
        <LoadError
          error={listQuery.error}
          refetch={listQuery.refetch}
          isFetching={listQuery.isFetching}
        />
      ) : data ? (
        <>
          {canEdit && (
            <div className="flex flex-wrap items-center gap-2">
              {data.gmailConfigured && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={connectBusy}
                  onClick={() => startOAuth.mutate('gmail')}
                  data-testid="rep-mailbox-connect-gmail"
                >
                  {t('connectGmail')}
                </Button>
              )}
              {data.outlookConfigured && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={connectBusy}
                  onClick={() => startOAuth.mutate('outlook')}
                  data-testid="rep-mailbox-connect-outlook"
                >
                  {t('connectOutlook')}
                </Button>
              )}
              {data.sandboxAvailable && (
                <>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={connectBusy}
                    onClick={() => connectSandbox.mutate('gmail')}
                    data-testid="rep-mailbox-connect-sandbox-gmail"
                  >
                    {t('connectSandboxGmail')}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={connectBusy}
                    onClick={() => connectSandbox.mutate('outlook')}
                    data-testid="rep-mailbox-connect-sandbox-outlook"
                  >
                    {t('connectSandboxOutlook')}
                  </Button>
                </>
              )}
              {!data.gmailConfigured && !data.outlookConfigured && !data.sandboxAvailable && (
                <p className="text-xs text-muted-foreground">{t('providersUnavailable')}</p>
              )}
            </div>
          )}

          {connectError && <ErrorText>{errorMessage(connectError)}</ErrorText>}

          {data.connections.length === 0 ? (
            <Empty compact title={t('emptyConnections')} />
          ) : (
            <div className="space-y-3">
              {data.connections.map((conn) => (
                <ConnectionRowCard
                  key={conn.id}
                  conn={conn}
                  canEdit={canEdit}
                  onMutated={refresh}
                />
              ))}
            </div>
          )}
        </>
      ) : null}
    </Card>
  );
}
