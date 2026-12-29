// SPDX-License-Identifier: AGPL-3.0-only
// Compact Notetaker status pill (shell header) and control strip (Meetings view) rendered strictly inside Ludy Desktop.
// Returns null in normal web browsers so non-desktop users see zero extra clutter.
import { Link } from '@tanstack/react-router';
import { useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { formatClock } from '@ludy/meeting-recorder';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import {
  DEFAULT_NOTETAKER_STATE,
  desktopNotetakerActions,
  getCachedDesktopNotetakerState,
  hasDesktopNotetakerBridge,
  subscribeDesktopNotetakerState,
  type NotetakerState,
} from '../lib/desktop-bridge.ts';

function getServerSnapshot(): NotetakerState | null {
  return null;
}

export function isNotetakerPillVisible(state: NotetakerState | null): boolean {
  if (!state || !state.desktopSignedIn || state.orgMismatch) return false;
  return (
    state.phase === 'recording' ||
    state.phase === 'paused' ||
    state.phase === 'preparing' ||
    state.phase === 'uploading' ||
    state.pendingRecordings > 0
  );
}

export interface DesktopNotetakerPillProps {
  readonly slug: string;
  readonly compact?: boolean;
}

export function DesktopNotetakerPill({ slug, compact = false }: DesktopNotetakerPillProps) {
  const t = useTranslations('nav.desktopNotetaker');
  const state = useSyncExternalStore(
    subscribeDesktopNotetakerState,
    getCachedDesktopNotetakerState,
    getServerSnapshot,
  );
  if (!hasDesktopNotetakerBridge() || !isNotetakerPillVisible(state) || !state) return null;

  const isRecording = state.phase === 'recording';
  const isPaused = state.phase === 'paused';
  const isPreparing = state.phase === 'preparing';
  const isUploading = state.phase === 'uploading';
  const formattedTime = formatClock(state.elapsedMs);

  let label: string;
  let dotClass: string;
  let borderClass: string;
  if (isRecording) {
    label = t('statusRecording', { time: formattedTime });
    dotClass = 'animate-pulse bg-destructive motion-reduce:animate-none';
    borderClass = 'border-destructive/40 text-foreground';
  } else if (isPaused) {
    label = t('statusPaused', { time: formattedTime });
    dotClass = 'bg-warning';
    borderClass = 'border-warning/40 text-foreground';
  } else if (isPreparing) {
    label = t('statusPreparing');
    dotClass = 'animate-pulse bg-muted-foreground motion-reduce:animate-none';
    borderClass = 'border-border text-muted-foreground';
  } else if (isUploading) {
    label = t('statusUploading');
    dotClass = 'animate-pulse bg-primary motion-reduce:animate-none';
    borderClass = 'border-border text-foreground';
  } else {
    label = t('pillPending', { count: state.pendingRecordings });
    dotClass = 'bg-warning';
    borderClass = 'border-warning/40 text-foreground';
  }

  return (
    <Link
      to="/$slug/meetings"
      params={{ slug }}
      aria-label={`${label}. ${t('pillOpenMeetings')}`}
      data-testid="desktop-notetaker-pill"
      data-phase={state.phase}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-background px-2.5 text-xs font-medium tabular-nums transition-colors hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-reduce:transition-none',
        compact ? 'min-h-11 px-2.5' : 'h-6 max-md:min-h-11',
        borderClass,
      )}
    >
      <span className={cn('inline-block size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
      <span className={cn('whitespace-nowrap', compact && 'max-w-28 truncate')}>{compact && (isRecording || isPaused) ? formattedTime : label}</span>
    </Link>
  );
}

export function DesktopNotetakerBar() {
  const t = useTranslations('nav.desktopNotetaker');
  const snapshot = useSyncExternalStore(
    subscribeDesktopNotetakerState,
    getCachedDesktopNotetakerState,
    getServerSnapshot,
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState(false);

  if (!hasDesktopNotetakerBridge()) return null;

  const state = snapshot ?? DEFAULT_NOTETAKER_STATE;
  const formattedTime = formatClock(state.elapsedMs);
  const isRecording = state.phase === 'recording';
  const isPaused = state.phase === 'paused';

  const run = async (key: string, fn: () => Promise<boolean>) => {
    if (busyAction !== null) return;
    setBusyAction(key);
    setActionError(false);
    try {
      const ok = await fn();
      if (!ok) setActionError(true);
    } catch {
      setActionError(true);
    } finally {
      setBusyAction(null);
    }
  };

  let statusLabel: string;
  let announceLabel: string;
  let dotClass: string;
  if (!state.desktopSignedIn) {
    statusLabel = t('statusSignedOut');
    announceLabel = statusLabel;
    dotClass = 'bg-muted-foreground';
  } else if (state.orgMismatch) {
    statusLabel = t('statusOrgMismatch');
    announceLabel = statusLabel;
    dotClass = 'bg-warning';
  } else {
    switch (state.phase) {
      case 'recording':
        statusLabel = t('statusRecording', { time: formattedTime });
        announceLabel = t('announceRecording');
        dotClass = 'animate-pulse bg-destructive motion-reduce:animate-none';
        break;
      case 'paused':
        statusLabel = t('statusPaused', { time: formattedTime });
        announceLabel = t('announcePaused');
        dotClass = 'bg-warning';
        break;
      case 'consent':
        statusLabel = t('statusConsent');
        announceLabel = statusLabel;
        dotClass = 'bg-muted-foreground';
        break;
      case 'preparing':
        statusLabel = t('statusPreparing');
        announceLabel = statusLabel;
        dotClass = 'animate-pulse bg-muted-foreground motion-reduce:animate-none';
        break;
      case 'uploading':
        statusLabel = t('statusUploading');
        announceLabel = statusLabel;
        dotClass = 'animate-pulse bg-primary motion-reduce:animate-none';
        break;
      case 'idle':
        statusLabel = t('statusIdle');
        announceLabel = statusLabel;
        dotClass = state.canRecord ? 'bg-success' : 'bg-muted-foreground';
        break;
    }
  }

  const canInteractScoped = state.desktopSignedIn && !state.orgMismatch;

  return (
    <section
      aria-label={announceLabel}
      data-testid="desktop-notetaker-bar"
      data-phase={state.phase}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-card-foreground"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className={cn('inline-block size-2 shrink-0 rounded-full', dotClass)} aria-hidden="true" />
        {/* Announce phase transitions once without reading the ticking clock every second. */}
        <span role="status" aria-live="polite" className="sr-only">
          {announceLabel}
        </span>
        <span className="text-sm font-medium tabular-nums">{statusLabel}</span>
        {canInteractScoped && state.pendingRecordings > 0 && (
          <Badge variant="outline" data-testid="desktop-notetaker-pending">
            {t('pendingCount', { count: state.pendingRecordings })}
          </Badge>
        )}
        {canInteractScoped && state.reconnectNeeded && !state.meetingsEnabled && (
          <span className="text-xs text-muted-foreground" data-testid="desktop-notetaker-reconnect">
            {t('reconnectNeeded')}
          </span>
        )}
        {actionError && (
          <span role="alert" className="text-xs text-destructive" data-testid="desktop-notetaker-error">
            {t('actionFailed')}
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {canInteractScoped && ((state.phase === 'idle' && state.canRecord) || state.phase === 'consent') && (
          <Button
            type="button"
            size="sm"
            disabled={busyAction !== null}
            onClick={() => void run('record', desktopNotetakerActions.openRecordConsent)}
            data-testid="desktop-notetaker-record-btn"
            className="max-md:min-h-11"
          >
            {t('record')}
          </Button>
        )}
        {canInteractScoped && isRecording && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void run('pause', desktopNotetakerActions.pauseRecording)}
            data-testid="desktop-notetaker-pause-btn"
            className="max-md:min-h-11"
          >
            {t('pause')}
          </Button>
        )}
        {canInteractScoped && isPaused && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busyAction !== null}
            onClick={() => void run('resume', desktopNotetakerActions.resumeRecording)}
            data-testid="desktop-notetaker-resume-btn"
            className="max-md:min-h-11"
          >
            {t('resume')}
          </Button>
        )}
        {canInteractScoped && (isRecording || isPaused) && (
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={busyAction !== null}
            onClick={() => void run('stop', desktopNotetakerActions.stopRecording)}
            data-testid="desktop-notetaker-stop-btn"
            className="max-md:min-h-11"
          >
            {t('stop')}
          </Button>
        )}
        {canInteractScoped && state.pendingRecordings > 0 && state.phase === 'idle' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busyAction !== null || state.retryingRecordings}
            onClick={() => void run('retry', desktopNotetakerActions.retryPendingRecordings)}
            data-testid="desktop-notetaker-retry-btn"
            className="max-md:min-h-11"
          >
            {t('retryUploads')}
          </Button>
        )}
        {canInteractScoped && state.quickAddAvailable && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => void run('quickAdd', desktopNotetakerActions.openQuickAdd)}
            data-testid="desktop-notetaker-quick-add-btn"
            className="max-md:min-h-11"
          >
            {t('quickAdd')}
          </Button>
        )}
        {state.desktopSignedIn && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busyAction !== null}
            onClick={() => void run('settings', desktopNotetakerActions.openSettings)}
            data-testid="desktop-notetaker-settings-btn"
            className="max-md:min-h-11"
          >
            {t('settings')}
          </Button>
        )}
      </div>
    </section>
  );
}
