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

// Whitespace, separators, controls, format characters (zero-width, bidi marks, soft hyphen) and the
// Hangul fillers render nothing, so a payload made only of them has nothing worth copying (#11339).
const INVISIBLE_RE = /[\s\p{Z}\p{Cc}\p{Cf}\u034F\u115F\u1160\u3164\uFFA0]/gu;

/** True when `text` has at least one character a reader would see once pasted. */
export function hasVisibleText(text: unknown): text is string {
  return typeof text === 'string' && text.replace(INVISIBLE_RE, '') !== '';
}

/** A count fit to show: a finite non-negative integer, else 0. */
export function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** A percentage fit for `aria-valuenow` and a bar width: a finite integer in 0..100, else 0. */
export function safePercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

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
  const copyingRef = useRef(false);

  useEffect(() => {
    seqRef.current += 1;
    copyingRef.current = false;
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
      copyingRef.current = false;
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
        disabled={disabled || !hasVisibleText(text)}
        data-testid={testId}
        onClick={() => {
          if (copyingRef.current || !hasVisibleText(text)) return;
          copyingRef.current = true;
          const seq = ++seqRef.current;
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          setStatus('idle');
          void (async () => {
            let ok = false;
            try {
              const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
              ok = await copyPlainText(text, clipboard);
            } catch {
              ok = false;
            } finally {
              // Release only our own lock: a reset or unmount already released it and a newer copy may hold it.
              if (seqRef.current === seq) copyingRef.current = false;
            }
            if (!mountedRef.current || seqRef.current !== seq) return;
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
  if (!hasVisibleText(minutesPlainText)) return null;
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
}: MeetingResultsTriageBarProps) {
  const t = useTranslations('meetings.results.triage');
  const active = safeCount(counts.active);
  const assigned = Math.min(safeCount(counts.assigned), active);
  const all = safeCount(counts.all);
  const pending = safeCount(counts.pending);
  const overdue = safeCount(counts.overdue);
  const assignedPercent = safePercent(counts.assignedPercent);
  const itemCount = safeCount(checklistItemCount);
  const progressText =
    active > 0
      ? t('progressLabel', { assigned: String(assigned), total: String(active) })
      : t('progressAllDismissed', { total: all });
  const progressAria =
    active > 0
      ? t('progressAria', { assigned: String(assigned), total: String(active) })
      : t('progressAllDismissed', { total: all });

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
            {pending > 0 && (
              <span className="text-muted-foreground tabular-nums">
                {t('progressPendingNote', { count: String(pending) })}
              </span>
            )}
            {overdue > 0 && (
              <span className="font-medium text-destructive tabular-nums" data-testid="action-items-progress-overdue">
                {t('progressOverdueNote', { count: String(overdue) })}
              </span>
            )}
          </div>
          <div
            role="progressbar"
            aria-label={progressAria}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={assignedPercent}
            className="h-1.5 w-44 max-w-full overflow-hidden rounded-full bg-muted"
            data-testid="action-items-progress-bar"
          >
            <div
              className="h-full rounded-full bg-primary motion-safe:transition-[width]"
              style={{ width: `${assignedPercent}%` }}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <ResultsCopyButton
            text={checklistPlainText}
            label={t('copyChecklist')}
            copiedLabel={t('copiedChecklist')}
            copiedAnnouncement={t('copiedChecklistStatus', { count: itemCount })}
            failedAnnouncement={t('copyFailed')}
            disabled={itemCount === 0 || !hasVisibleText(checklistPlainText)}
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
          const count = safeCount(counts[bucket]);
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
      role="status"
      aria-live="polite"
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
