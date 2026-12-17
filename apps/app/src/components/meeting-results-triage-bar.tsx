// SPDX-License-Identifier: AGPL-3.0-only
// Accessible action-item progress strip, quick-triage filter pills, empty-filter reset,
// and 1-click reader/recorder copy buttons for MeetingResults (#9707).
// Zero extra RPC calls; works 100% with AI off.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import {
  ACTION_ITEM_TRIAGE_BUCKETS,
  type ActionItemTriageBucket,
  type ActionItemTriageCounts,
} from '../lib/meeting-results-workbench.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';

const COPY_RESET_MS = 2000;

export interface ResultsCopyButtonProps {
  text: string;
  label: string;
  copiedLabel: string;
  copiedAnnouncement: string;
  failedAnnouncement: string;
  disabled?: boolean | undefined;
  resetKey?: string | undefined;
  testId: string;
}

/**
 * 1-click clipboard copy button with polite `aria-live` status feedback,
 * stale-async sequence guarding, and automatic reset timer cleanup on unmount.
 */
export function ResultsCopyButton({
  text,
  label,
  copiedLabel,
  copiedAnnouncement,
  failedAnnouncement,
  disabled = false,
  resetKey = '',
  testId,
}: ResultsCopyButtonProps) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus('idle');
  }, [text, resetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const liveText =
    status === 'copied'
      ? copiedAnnouncement
      : status === 'failed'
        ? failedAnnouncement
        : '';

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        disabled={disabled || text === ''}
        data-testid={testId}
        onClick={() => {
          const seq = ++seqRef.current;
          void (async () => {
            const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
            const ok = await copyPlainText(text, clipboard);
            if (!mountedRef.current || seqRef.current !== seq) return;
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            if (ok) {
              setStatus('copied');
              timerRef.current = setTimeout(() => {
                if (!mountedRef.current || seqRef.current !== seq) return;
                setStatus('idle');
                timerRef.current = null;
              }, COPY_RESET_MS);
            } else {
              setStatus('failed');
            }
          })();
        }}
      >
        {status === 'copied' ? copiedLabel : label}
      </Button>
      <span
        role="status"
        aria-live="polite"
        className={status === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
        data-testid={`${testId}-status`}
      >
        {liveText}
      </span>
    </span>
  );
}

/** Header 1-click Copy Minutes action accessible to both published readers and recorders. */
export function MeetingResultsCopyMinutesButton({
  meetingId,
  minutesPlainText,
}: {
  meetingId: string;
  minutesPlainText: string;
}) {
  const t = useTranslations('meetings.results.triage');
  if (minutesPlainText === '') return null;
  return (
    <ResultsCopyButton
      text={minutesPlainText}
      label={t('copyMinutes')}
      copiedLabel={t('copiedMinutes')}
      copiedAnnouncement={t('copiedMinutesStatus')}
      failedAnnouncement={t('copyFailed')}
      resetKey={meetingId}
      testId="results-copy-minutes"
    />
  );
}

export interface MeetingResultsTriageBarProps {
  meetingId: string;
  counts: ActionItemTriageCounts;
  activeBucket: ActionItemTriageBucket;
  onSelectBucket: (bucket: ActionItemTriageBucket) => void;
  checklistPlainText: string;
  checklistItemCount: number;
  minutesPlainText?: string | undefined;
  showMinutesCopy?: boolean | undefined;
}

/**
 * Compact progress strip, 1-click triage filter pills with live counts, and 1-click
 * checklist copy button above the MeetingResults action-items list.
 */
export function MeetingResultsTriageBar({
  meetingId,
  counts,
  activeBucket,
  onSelectBucket,
  checklistPlainText,
  checklistItemCount,
  minutesPlainText = '',
  showMinutesCopy = false,
}: MeetingResultsTriageBarProps) {
  const t = useTranslations('meetings.results.triage');
  const progressText =
    counts.active > 0
      ? t('progressLabel', { assigned: String(counts.assigned), total: String(counts.active) })
      : t('progressAllDismissed', { total: String(counts.all) });
  const progressAria =
    counts.active > 0
      ? t('progressAria', { assigned: String(counts.assigned), total: String(counts.active) })
      : t('progressAllDismissed', { total: String(counts.all) });

  return (
    <div
      className="mt-2 space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
      data-testid="action-items-triage-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span className="font-medium text-foreground tabular-nums" data-testid="action-items-progress-text">
              {progressText}
            </span>
            {counts.pending > 0 && (
              <span className="text-muted-foreground tabular-nums">
                {t('progressPendingNote', { count: String(counts.pending) })}
              </span>
            )}
            {counts.overdue > 0 && (
              <span className="font-medium text-destructive tabular-nums" data-testid="action-items-progress-overdue">
                {t('progressOverdueNote', { count: String(counts.overdue) })}
              </span>
            )}
          </div>
          <div
            role="progressbar"
            aria-label={progressAria}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={counts.assignedPercent}
            className="h-1.5 w-44 max-w-full overflow-hidden rounded-full bg-muted"
            data-testid="action-items-progress-bar"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width]"
              style={{ width: `${counts.assignedPercent}%` }}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {showMinutesCopy && minutesPlainText !== '' && (
            <MeetingResultsCopyMinutesButton meetingId={meetingId} minutesPlainText={minutesPlainText} />
          )}
          <ResultsCopyButton
            text={checklistPlainText}
            label={t('copyChecklist')}
            copiedLabel={t('copiedChecklist')}
            copiedAnnouncement={t('copiedChecklistStatus', { count: checklistItemCount })}
            failedAnnouncement={t('copyFailed')}
            disabled={checklistItemCount === 0 || checklistPlainText === ''}
            resetKey={meetingId}
            testId="results-copy-checklist"
          />
        </div>
      </div>

      <div
        role="group"
        aria-label={t('filterGroupLabel')}
        className="flex flex-wrap items-center gap-1.5"
        data-testid="action-items-triage-filters"
      >
        {ACTION_ITEM_TRIAGE_BUCKETS.map((bucket) => {
          const pressed = activeBucket === bucket;
          const count = counts[bucket];
          return (
            <Button
              key={bucket}
              type="button"
              size="sm"
              variant={pressed ? 'default' : 'outline'}
              aria-pressed={pressed}
              className="max-md:min-h-11 tabular-nums"
              data-testid={`action-items-filter-${bucket}`}
              onClick={() => onSelectBucket(bucket)}
            >
              {t(bucket, { count: String(count) })}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

/** Empty-filter state with a 1-click reset button back to All items. */
export function MeetingResultsTriageEmpty({ onReset }: { onReset: () => void }) {
  const t = useTranslations('meetings.results.triage');
  return (
    <div
      className="mt-2 space-y-2 rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
      data-testid="action-items-filter-empty"
    >
      <p>{t('emptyFiltered')}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        data-testid="action-items-filter-reset"
        onClick={onReset}
      >
        {t('resetFilter')}
      </Button>
    </div>
  );
}
