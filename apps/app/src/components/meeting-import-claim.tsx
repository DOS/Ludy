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
import { getCurrentOrg } from '../lib/http-fetch.ts';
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

// The longest platform title a failure line shows, in code points; longer titles end with an ellipsis.
export const CLAIM_TITLE_MAX = 120;

function isUnsafeTitleCodePoint(code: number): boolean {
  return (
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0x061c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

/**
 * A third-party recording title made safe to show: control, bidi override/isolate, zero-width and tag characters and lone surrogates
 * are dropped, whitespace is collapsed, and the result is clamped to `CLAIM_TITLE_MAX` code points. Returns '' when nothing is left.
 */
export function sanitizeClaimTitle(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  let out = '';
  // for..of walks code points, so a lone surrogate arrives as its own unit and is dropped.
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    // Line breaks and other controls become a space so words stay apart; invisible and bidi characters are dropped.
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) out += ' ';
    else if (!isUnsafeTitleCodePoint(code)) out += ch;
  }
  const collapsed = out.normalize('NFC').replace(/\s+/gu, ' ').trim();
  const points = Array.from(collapsed);
  if (points.length <= CLAIM_TITLE_MAX) return collapsed;
  return `${points.slice(0, CLAIM_TITLE_MAX - 1).join('').trimEnd()}…`;
}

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
  const listOk = recordings.isSuccess;
  // The active org (read on render; the router clears the query cache and re-renders on a switch): a switch bumps the epoch so a claim started for the previous org never writes state or invalidates queries afterwards.
  const orgKey = on ? getCurrentOrg() : null;
  const orgRef = useRef<string | null>(orgKey);
  const epochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (orgRef.current === orgKey) return;
    orgRef.current = orgKey;
    epochRef.current += 1;
    tried.current = new Set();
    inFlightRef.current = new Set();
    succeededRef.current = new Set();
    setClaiming([]);
    setFailures({});
    setAgain(0);
  }, [orgKey]);

  useEffect(() => {
    // Prune only from a list the server answered for this org: a transient error or refetch never wipes the rows already tried.
    if (!on || rows === undefined || !listOk) return;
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
  }, [on, rows, listOk]);

  useEffect(() => {
    // Meetings off for this org: cached rows never start a claim.
    if (!on || orgRef.current !== orgKey) return;
    const epoch = epochRef.current;
    const tracked = { tried: tried.current, inFlight: inFlightRef.current, succeeded: succeededRef.current };
    // Live only while mounted and still on the org the claim started for.
    const live = () => mountedRef.current && epochRef.current === epoch;
    for (const { id, meetingId, transcript } of rowsToClaim(rows, tracked.tried)) {
      if (tracked.inFlight.has(id)) continue;
      tracked.tried.add(id);
      tracked.inFlight.add(id);
      setClaiming((now) => (now.includes(id) ? now : [...now, id]));
      // A transcript-only recording (C2, #3174) is claimed by its own route: the staged file is the platform's lines, not audio.
      // Started inside a then() so a synchronous throw still settles through the cleanup below.
      void Promise.resolve()
        .then(() => (transcript ? claimImportedTranscript(meetingId, id) : claimImportedMedia(meetingId, id)))
        .then(() => {
          tracked.succeeded.add(id);
          if (live()) {
            setFailures((prev) => clearRecordingClaimFailure(prev, id));
          }
        })
        // The row moved on (another tab claimed it): clear only this row's failure, never sibling failures.
        .catch((error: unknown) => {
          if (isBenignClaimRefusal(error)) {
            tracked.succeeded.add(id);
            if (live()) {
              setFailures((prev) => clearRecordingClaimFailure(prev, id));
            }
          } else if (live()) {
            setFailures((prev) => setRecordingClaimFailure(prev, id, error));
          }
        })
        .finally(async () => {
          try {
            // Wait for the new list before the row stops counting as "being claimed", so the "waiting" line does not flash between the two.
            if (live()) {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: orpc.meetingPlatform.recordings.key() }),
                queryClient.invalidateQueries({ queryKey: orpc.meetings.key() }),
              ]);
            }
          } catch {
            // A failed refresh only delays the list; the row still stops counting as "being claimed".
          } finally {
            tracked.inFlight.delete(id);
            if (live()) {
              setClaiming((now) => now.filter((x) => x !== id));
            }
          }
        });
    }
  }, [on, orgKey, rows, again]);

  if (!on) return null;
  const visibleFailures = pruneRecordingClaimFailures(failures, rows);
  const summary = summarizeImportClaimState(rows, claiming, visibleFailures);
  const failedEntries = Object.entries(visibleFailures);
  if (summary.claimingCount === 0 && summary.waitingCount === 0 && failedEntries.length === 0) return null;

  const titleById = new Map((rows ?? []).map((row) => [row.id, sanitizeClaimTitle(row.title)]));
  const busy = claiming.length > 0;

  const handleRetry = () => {
    // The ref, not state: a second click before React commits still sees the claims already started.
    if (inFlightRef.current.size > 0 || busy) return;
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
              disabled={busy}
              aria-busy={busy}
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
