// SPDX-License-Identifier: AGPL-3.0-only
// Calm 1-glance Bulk Send batch progress strip with native <progress> bar, 4 status count pills,
// 1-click filter jump buttons with aria-disabled focus retention, and polite live region (Slice 94, #8995).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type { SignBulkRecipientStatus } from '../../lib/sign-api.ts';
import {
  computeBulkBatchMetrics,
  resolveBulkWaitingFilterStatus,
  type SignBulkMetricRecipient,
} from '../../lib/sign-bulk-public-ux.ts';

export interface SignBulkProgressStripProps {
  readonly recipients: readonly SignBulkMetricRecipient[];
  readonly activeFilter: SignBulkRecipientStatus | 'all';
  readonly onSelectFilter: (next: SignBulkRecipientStatus | 'all') => void | Promise<void>;
  readonly resetKey?: string | undefined;
}

type JumpTarget = 'failed' | 'waiting' | null;

export function SignBulkProgressStrip({
  recipients,
  activeFilter,
  onSelectFilter,
  resetKey,
}: SignBulkProgressStripProps) {
  const t = useTranslations('sign.bulkPublicV2');
  const [busyJump, setBusyJump] = useState<JumpTarget>(null);
  const [announcement, setAnnouncement] = useState('');
  const busyJumpRef = useRef<JumpTarget>(null);
  const scopeKeyRef = useRef(resetKey ?? '');

  useEffect(() => {
    if (scopeKeyRef.current === (resetKey ?? '')) return;
    scopeKeyRef.current = resetKey ?? '';
    busyJumpRef.current = null;
    setBusyJump(null);
    setAnnouncement('');
  }, [resetKey]);

  const metrics = useMemo(() => computeBulkBatchMetrics(recipients), [recipients]);
  const waitingFilterStatus = useMemo(
    () => resolveBulkWaitingFilterStatus(recipients),
    [recipients],
  );

  const runJump = async (target: Exclude<JumpTarget, null>, nextFilter: SignBulkRecipientStatus, message: string) => {
    if (busyJumpRef.current !== null) return;
    const activeScope = scopeKeyRef.current;
    busyJumpRef.current = target;
    setBusyJump(target);
    try {
      await onSelectFilter(nextFilter);
      if (scopeKeyRef.current === activeScope) {
        setAnnouncement(message);
      }
    } finally {
      if (scopeKeyRef.current === activeScope) {
        busyJumpRef.current = null;
        setBusyJump(null);
      }
    }
  };

  const isFailedActive = activeFilter === 'failed';
  const isWaitingActive = activeFilter === 'queued' || activeFilter === 'merging';

  return (
    <div
      className="space-y-3 rounded-lg border border-border/80 bg-muted/20 p-3.5"
      data-testid="sign-bulk-progress-strip"
    >
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">{t('progressTitle')}</span>
          <span
            className="font-semibold text-foreground tabular-nums"
            data-testid="sign-bulk-progress-percent"
          >
            {metrics.completionPercent}%
          </span>
        </div>
        <progress
          max={100}
          value={metrics.completionPercent}
          aria-label={t('progressAria', {
            percent: String(metrics.completionPercent),
            completed: String(metrics.completed),
            total: String(metrics.total),
          })}
          className="block h-2 w-full accent-primary"
          data-testid="sign-bulk-progress-bar"
        />
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div
          className="rounded-md border border-border/70 bg-card px-3 py-2"
          data-testid="sign-bulk-metric-total"
        >
          <p className="text-xs text-muted-foreground">{t('metricTotal')}</p>
          <p className="text-base font-semibold text-foreground tabular-nums">{metrics.total}</p>
        </div>
        <div
          className="rounded-md border border-border/70 bg-card px-3 py-2"
          data-testid="sign-bulk-metric-completed"
        >
          <p className="text-xs text-muted-foreground">{t('metricCompleted')}</p>
          <p className="text-base font-semibold text-success tabular-nums">{metrics.completed}</p>
        </div>
        <div
          className="rounded-md border border-border/70 bg-card px-3 py-2"
          data-testid="sign-bulk-metric-waiting"
        >
          <p className="text-xs text-muted-foreground">{t('metricWaiting')}</p>
          <p className="text-base font-semibold text-foreground tabular-nums">{metrics.waiting}</p>
        </div>
        <div
          className="rounded-md border border-border/70 bg-card px-3 py-2"
          data-testid="sign-bulk-metric-failed"
        >
          <p className="text-xs text-muted-foreground">{t('metricFailed')}</p>
          <p
            className={cn(
              'text-base font-semibold tabular-nums',
              metrics.failed > 0 ? 'text-destructive' : 'text-foreground',
            )}
          >
            {metrics.failed}
          </p>
        </div>
      </div>

      {metrics.failed > 0 || metrics.waiting > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {metrics.failed > 0 ? (
            <Button
              type="button"
              variant={isFailedActive ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-11"
              aria-pressed={isFailedActive}
              aria-disabled={busyJump !== null ? 'true' : undefined}
              onClick={() =>
                void runJump(
                  'failed',
                  'failed',
                  t('announceJumpFailed', { count: String(metrics.failed) }),
                )
              }
              data-testid="sign-bulk-quick-jump-failed"
            >
              {t('quickJumpFailed', { count: String(metrics.failed) })}
            </Button>
          ) : null}
          {metrics.waiting > 0 ? (
            <Button
              type="button"
              variant={isWaitingActive ? 'secondary' : 'outline'}
              size="sm"
              className="min-h-11"
              aria-pressed={isWaitingActive}
              aria-disabled={busyJump !== null ? 'true' : undefined}
              onClick={() =>
                void runJump(
                  'waiting',
                  waitingFilterStatus,
                  t('announceJumpWaiting', { count: String(metrics.waiting) }),
                )
              }
              data-testid="sign-bulk-quick-jump-waiting"
            >
              {t('quickJumpWaiting', { count: String(metrics.waiting) })}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-bulk-progress-live-region"
      >
        {announcement}
      </div>
    </div>
  );
}
