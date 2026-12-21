// SPDX-License-Identifier: AGPL-3.0-only
// The receiving end of an import (meetings integrations C1, #3173): when Ludy's worker has copied a platform recording's audio and the row is "staged", the member's own request claims it
// through the media route an upload uses (the server seals it with the meeting key, which only a member's request can); a transcript-only recording (C2, #3174) is claimed through its own route. Mounted on every Meetings page, so the member's next visit to any of
// them claims it. Each row is claimed once per page mount (never in a loop); a refusal is shown once and the server's status drives the rest, a row nobody claims within 55 minutes fails
// "not_claimed" and is imported again. Nothing here calls a model or starts a recording.
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { claimImportedMedia, claimImportedTranscript, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isBenignClaimRefusal, rowsToClaim } from '../lib/meeting-platform.ts';
import {
  clearRecordingClaimFailure,
  planImportClaimRetry,
  pruneRecordingClaimFailures,
  setRecordingClaimFailure,
  summarizeImportClaimState,
} from '../lib/meeting-integrations-workbench.ts';
import { useMeetingPlatformRecordings } from './meeting-recordings.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';

export function ImportAutoClaim() {
  const t = useTranslations('meetings.platform.claim');
  const on = meetingsInstalled();
  const recordings = useMeetingPlatformRecordings(on);
  // StrictMode-safe mount guard so settled promises after unmount never trigger state updates.
  const mountedRef = useRef(true);
  // The rows this page already tried, so a refusal is never retried in a loop.
  const tried = useRef<Set<string>>(new Set());
  // Rows currently executing a claim request, preventing duplicate concurrent claims.
  const inFlightRef = useRef<Set<string>>(new Set());
  // Rows that already succeeded (or benignly moved on) during this mount.
  const succeededRef = useRef<Set<string>>(new Set());
  const [claiming, setClaiming] = useState<readonly string[]>([]);
  const [failures, setFailures] = useState<Record<string, unknown>>({});
  // Bumped by "Thử lại": the effect runs again only for failed/unclaimed non-in-flight rows.
  const [again, setAgain] = useState(0);
  const rows = recordings.data;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (rows === undefined) return;
    const stagedIds = new Set<string>();
    for (const row of rows) {
      if (row.status === 'staged') stagedIds.add(row.id);
    }
    for (const id of tried.current) {
      if (!stagedIds.has(id) && !inFlightRef.current.has(id)) {
        tried.current.delete(id);
      }
    }
    for (const id of succeededRef.current) {
      if (!stagedIds.has(id)) {
        succeededRef.current.delete(id);
      }
    }
    setFailures((prev) => {
      const next = pruneRecordingClaimFailures(prev, rows);
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [rows]);

  useEffect(() => {
    for (const { id, meetingId, transcript } of rowsToClaim(rows, tried.current)) {
      if (inFlightRef.current.has(id)) continue;
      tried.current.add(id);
      inFlightRef.current.add(id);
      setClaiming((now) => (now.includes(id) ? now : [...now, id]));
      // A transcript-only recording (C2, #3174) is claimed by its own route: the staged file is the platform's lines, not audio.
      void (transcript ? claimImportedTranscript(meetingId, id) : claimImportedMedia(meetingId, id))
        .then(() => {
          succeededRef.current.add(id);
          if (mountedRef.current) {
            setFailures((prev) => clearRecordingClaimFailure(prev, id));
          }
        })
        // The row moved on (another tab claimed it): clear only this row's failure, never sibling failures.
        .catch((error: unknown) => {
          if (isBenignClaimRefusal(error)) {
            succeededRef.current.add(id);
            if (mountedRef.current) {
              setFailures((prev) => clearRecordingClaimFailure(prev, id));
            }
          } else if (mountedRef.current) {
            setFailures((prev) => setRecordingClaimFailure(prev, id, error));
          }
        })
        .finally(async () => {
          try {
            // Wait for the new list before the row stops counting as "being claimed", so the "waiting" line does not flash between the two.
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: orpc.meetingPlatform.recordings.key() }),
              queryClient.invalidateQueries({ queryKey: orpc.meetings.key() }),
            ]);
          } finally {
            inFlightRef.current.delete(id);
            if (mountedRef.current) {
              setClaiming((now) => now.filter((x) => x !== id));
            }
          }
        });
    }
  }, [rows, again]);

  if (!on) return null;
  const visibleFailures = pruneRecordingClaimFailures(failures, rows);
  const summary = summarizeImportClaimState(rows, claiming, visibleFailures);
  const failedEntries = Object.entries(visibleFailures);
  if (summary.claimingCount === 0 && summary.waitingCount === 0 && failedEntries.length === 0) return null;

  const titleById = new Map((rows ?? []).map((row) => [row.id, row.title]));

  const handleRetry = () => {
    if (claiming.length > 0) return;
    const plan = planImportClaimRetry(rows, tried.current, claiming, visibleFailures, succeededRef.current);
    if (plan.retryIds.length === 0) return;
    for (const id of plan.retryIds) {
      tried.current.delete(id);
    }
    setFailures(plan.nextFailures);
    setAgain((n) => n + 1);
  };

  return (
    <div className="space-y-2" data-testid="meeting-import-claim">
      {summary.claimingCount > 0 && (
        <p className="text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="meeting-import-claiming">
          {t('working')}{' '}
          <span data-testid="meeting-import-counts">
            {t('workbench.counts', { active: String(summary.claimingCount), waiting: String(summary.waitingCount) })}
          </span>
        </p>
      )}
      {summary.claimingCount === 0 && summary.waitingCount > 0 && (
        <p className="text-sm text-muted-foreground" role="status" aria-live="polite" data-testid="meeting-import-waiting">
          {t('waiting')}{' '}
          <span data-testid="meeting-import-counts">
            {t('workbench.counts', { active: '0', waiting: String(summary.waitingCount) })}
          </span>
        </p>
      )}
      {failedEntries.length > 0 && (
        <div className="space-y-2" data-testid="meeting-import-claim-errors">
          {failedEntries.length > 1 && (
            <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="meeting-import-claim-failed-count">
              {t('workbench.failedCount', { count: String(failedEntries.length) })}
            </p>
          )}
          <div className="flex flex-wrap items-start gap-2">
            <div className="space-y-1">
              {failedEntries.map(([recordingId, err]) => {
                const title = titleById.get(recordingId);
                return (
                  <div key={recordingId} data-testid="meeting-import-claim-error" data-recording-id={recordingId}>
                    <ErrorText>{title ? `${title}: ${errorMessage(err)}` : errorMessage(err)}</ErrorText>
                  </div>
                );
              })}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={claiming.length > 0}
              data-testid="meeting-import-claim-retry"
              onClick={handleRetry}
            >
              {t('retry')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
