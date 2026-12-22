// SPDX-License-Identifier: AGPL-3.0-only
// The receiving end of an import (meetings integrations C1, #3173): when Ludy's worker has copied a platform recording's audio and the row is "staged", the member's own request claims it
// through the media route an upload uses (the server seals it with the meeting key, which only a member's request can); a transcript-only recording (C2, #3174) is claimed through its own route. Mounted on every Meetings page, so the member's next visit to any of
// them claims it. Each row is claimed once per page mount (never in a loop); a refusal is shown once and the server's status drives the rest, a row nobody claims within 55 minutes fails
// "not_claimed" and is imported again. Nothing here calls a model or starts a recording.
import { QueryClientContext, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { INVISIBLE_PATTERN } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import {
  claimImportedMedia,
  claimImportedTranscript,
  errorMessage,
  orpc,
  queryClient as fallbackQueryClient,
} from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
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

const UNSAFE_TITLE_RE = new RegExp(`(?:[\\p{Cc}\\p{Cf}\\u2028\\u2029]|${INVISIBLE_PATTERN})+`, 'gu');

interface OrgSnapshot {
  orgSlug: string;
  cachedOrgSlug: string;
  orgId: string;
  cacheEpoch: number;
}

function readActiveOrgSlug(): string {
  const slug = getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
}

function readCachedOrgIdentity(queryClient: QueryClient): { orgId: string; slug: string } {
  if (typeof queryClient.getQueryData !== 'function') return { orgId: '', slug: '' };
  try {
    const queryKey = orpc.org.get.queryOptions().queryKey;
    const data = queryClient.getQueryData<{ orgId?: unknown; slug?: unknown }>(queryKey);
    return {
      orgId: typeof data?.orgId === 'string' ? data.orgId.trim() : '',
      slug: typeof data?.slug === 'string' ? data.slug.trim() : '',
    };
  } catch {
    return { orgId: '', slug: '' };
  }
}

function captureOrgSnapshot(queryClient: QueryClient): OrgSnapshot {
  const cached = readCachedOrgIdentity(queryClient);
  return {
    orgSlug: readActiveOrgSlug(),
    cachedOrgSlug: cached.slug,
    orgId: cached.orgId,
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function didOrgIdentityChange(prev: OrgSnapshot, next: OrgSnapshot): boolean {
  if (prev.cacheEpoch !== next.cacheEpoch) return true;
  if (prev.orgSlug !== next.orgSlug) return true;
  if (prev.orgId !== '' && next.orgId !== prev.orgId) return true;
  if (prev.cachedOrgSlug !== '' && next.cachedOrgSlug !== prev.cachedOrgSlug) return true;
  if (prev.orgSlug === '' && prev.orgId === '' && prev.cachedOrgSlug === '' && (next.orgId !== '' || next.cachedOrgSlug !== '')) {
    return true;
  }
  return false;
}

function isSameOrgSnapshot(queryClient: QueryClient, origin: OrgSnapshot): boolean {
  return !didOrgIdentityChange(origin, captureOrgSnapshot(queryClient));
}

function useSafeQueryClient(): QueryClient {
  const fromContext = useContext(QueryClientContext);
  return useQueryClient(fromContext ?? fallbackQueryClient);
}

function sanitizeImportText(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  let withoutLoneSurrogates = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    withoutLoneSurrogates += ch;
  }
  return withoutLoneSurrogates.replace(UNSAFE_TITLE_RE, '').normalize('NFC').trim();
}

function safeInvalidate(qc: QueryClient, queryKey: readonly unknown[]): Promise<void> {
  if (typeof qc.invalidateQueries !== 'function') return Promise.resolve();
  try {
    return Promise.resolve(qc.invalidateQueries({ queryKey })).catch(() => undefined);
  } catch {
    return Promise.resolve();
  }
}

export function ImportAutoClaim() {
  const t = useTranslations('meetings.platform.claim');
  const qc = useSafeQueryClient();
  const on = meetingsInstalled();
  const recordings = useMeetingPlatformRecordings(on);
  const currentOrg = captureOrgSnapshot(qc);

  // StrictMode-safe mount guard so settled promises after unmount never trigger state updates.
  const mountedRef = useRef(true);
  const prevOrgRef = useRef<OrgSnapshot>(currentOrg);
  const orgEpochRef = useRef(0);
  // The rows this page already tried, so a refusal is never retried in a loop.
  const tried = useRef<Set<string>>(new Set());
  // Rows currently executing a claim request, preventing duplicate concurrent claims.
  const inFlightRef = useRef<Set<string>>(new Set());
  // Rows that already succeeded (or benignly moved on) during this mount.
  const succeededRef = useRef<Set<string>>(new Set());
  // Synchronous retry lock so same-tick double clicks cannot queue duplicate retries.
  const retryingRef = useRef(false);
  const [claiming, setClaiming] = useState<readonly string[]>([]);
  const [failures, setFailures] = useState<Record<string, unknown>>({});
  // Bumped by "Thử lại": the effect runs again only for failed/unclaimed non-in-flight rows.
  const [again, setAgain] = useState(0);
  const rows = recordings.data;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      retryingRef.current = false;
    };
  }, []);

  useEffect(() => {
    const prev = prevOrgRef.current;
    const next: OrgSnapshot = {
      orgSlug: currentOrg.orgSlug,
      cachedOrgSlug: currentOrg.cachedOrgSlug,
      orgId: currentOrg.orgId,
      cacheEpoch: currentOrg.cacheEpoch,
    };
    if (didOrgIdentityChange(prev, next)) {
      prevOrgRef.current = next;
      orgEpochRef.current += 1;
      tried.current.clear();
      inFlightRef.current.clear();
      succeededRef.current.clear();
      retryingRef.current = false;
      setClaiming([]);
      setFailures({});
    } else if ((prev.orgId === '' && next.orgId !== '') || (prev.cachedOrgSlug === '' && next.cachedOrgSlug !== '')) {
      prevOrgRef.current = next;
    }
  }, [currentOrg.orgSlug, currentOrg.cachedOrgSlug, currentOrg.orgId, currentOrg.cacheEpoch]);

  useEffect(() => {
    if (rows === undefined || !Array.isArray(rows)) return;
    const stagedIds = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row !== 'object' || row.status !== 'staged' || typeof row.id !== 'string') continue;
      const cleanId = sanitizeImportText(row.id);
      if (cleanId === '') continue;
      stagedIds.add(row.id);
      stagedIds.add(cleanId);
    }
    for (const id of tried.current) {
      const cleanId = sanitizeImportText(id);
      if (!stagedIds.has(id) && !stagedIds.has(cleanId) && !inFlightRef.current.has(cleanId)) {
        tried.current.delete(id);
      }
    }
    for (const id of succeededRef.current) {
      const cleanId = sanitizeImportText(id);
      if (!stagedIds.has(id) && !stagedIds.has(cleanId)) {
        succeededRef.current.delete(id);
      }
    }
    setFailures((prev) => {
      const next = pruneRecordingClaimFailures(prev, rows);
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [rows]);

  useEffect(() => {
    retryingRef.current = false;
    if (!on) return;
    const claimEpoch = orgEpochRef.current;
    const claimOrigin = captureOrgSnapshot(qc);
    const isCurrentClaim = () =>
      mountedRef.current && orgEpochRef.current === claimEpoch && isSameOrgSnapshot(qc, claimOrigin);

    for (const entry of rowsToClaim(rows, tried.current)) {
      const rawId = typeof entry?.id === 'string' ? entry.id : '';
      const rawMeetingId = typeof entry?.meetingId === 'string' ? entry.meetingId : '';
      const cleanId = sanitizeImportText(rawId);
      const cleanMeetingId = sanitizeImportText(rawMeetingId);
      if (cleanId === '' || cleanMeetingId === '') continue;
      if (inFlightRef.current.has(cleanId)) continue;

      tried.current.add(rawId);
      if (cleanId !== rawId) tried.current.add(cleanId);
      inFlightRef.current.add(cleanId);
      setClaiming((now) => (now.includes(cleanId) ? now : [...now, cleanId]));

      // A transcript-only recording (C2, #3174) is claimed by its own route: the staged file is the platform's lines, not audio.
      let claimPromise: Promise<unknown>;
      try {
        claimPromise = Promise.resolve(
          entry.transcript ? claimImportedTranscript(cleanMeetingId, cleanId) : claimImportedMedia(cleanMeetingId, cleanId),
        );
      } catch (syncError) {
        claimPromise = Promise.reject(syncError);
      }

      void claimPromise
        .then(() => {
          if (!isCurrentClaim()) return;
          succeededRef.current.add(cleanId);
          setFailures((prev) => clearRecordingClaimFailure(prev, cleanId));
        })
        // The row moved on (another tab claimed it): clear only this row's failure, never sibling failures.
        .catch((error: unknown) => {
          if (!isCurrentClaim()) return;
          if (isBenignClaimRefusal(error)) {
            succeededRef.current.add(cleanId);
            setFailures((prev) => clearRecordingClaimFailure(prev, cleanId));
          } else {
            setFailures((prev) => setRecordingClaimFailure(prev, cleanId, error));
          }
        })
        .finally(async () => {
          const sameOrg = () => orgEpochRef.current === claimEpoch && isSameOrgSnapshot(qc, claimOrigin);
          try {
            if (sameOrg()) {
              // Wait for the new list before the row stops counting as "being claimed", so the "waiting" line does not flash between the two.
              // Keep invalidating on same-org unmount so another Meetings page sees the finished claim immediately.
              await Promise.all([
                safeInvalidate(qc, orpc.meetingPlatform.recordings.key()),
                safeInvalidate(qc, orpc.meetings.key()),
              ]);
            }
          } catch {
            // Never let a failed cache invalidation surface as an unhandled rejection.
          } finally {
            if (sameOrg()) {
              inFlightRef.current.delete(cleanId);
              if (mountedRef.current) {
                setClaiming((now) => now.filter((x) => x !== cleanId));
              }
            }
          }
        });
    }
  }, [on, rows, again, qc, currentOrg.orgSlug, currentOrg.cachedOrgSlug, currentOrg.orgId, currentOrg.cacheEpoch]);

  if (!on) return null;
  const orgChangedInRender = didOrgIdentityChange(prevOrgRef.current, currentOrg);
  const effectiveClaiming: readonly string[] = orgChangedInRender ? [] : claiming;
  const effectiveFailures: Record<string, unknown> = orgChangedInRender ? {} : failures;
  const visibleFailures = pruneRecordingClaimFailures(effectiveFailures, rows);
  const summary = summarizeImportClaimState(rows, effectiveClaiming, visibleFailures);
  const failedEntries = Object.entries(visibleFailures);
  if (summary.claimingCount === 0 && summary.waitingCount === 0 && failedEntries.length === 0) return null;

  const titleById = new Map<string, string>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
    const cleanTitle = sanitizeImportText(row.title);
    if (cleanTitle === '') continue;
    titleById.set(row.id, cleanTitle);
    const normalizedId = sanitizeImportText(row.id).toLowerCase();
    if (normalizedId !== '' && !titleById.has(normalizedId)) {
      titleById.set(normalizedId, cleanTitle);
    }
  }

  const handleRetry = () => {
    if (orgChangedInRender || effectiveClaiming.length > 0 || inFlightRef.current.size > 0 || retryingRef.current) {
      return;
    }
    const plan = planImportClaimRetry(rows, tried.current, effectiveClaiming, visibleFailures, succeededRef.current);
    if (plan.retryIds.length === 0) return;
    retryingRef.current = true;
    const retrySet = new Set(plan.retryIds);
    for (const id of plan.retryIds) {
      tried.current.delete(id);
    }
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
        const cleanRowId = sanitizeImportText(row.id);
        if (retrySet.has(cleanRowId) || retrySet.has(cleanRowId.toLowerCase())) {
          tried.current.delete(row.id);
          tried.current.delete(cleanRowId);
        }
      }
    }
    setFailures(plan.nextFailures);
    setAgain((n) => n + 1);
  };

  const isClaiming = effectiveClaiming.length > 0;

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
                const title = titleById.get(recordingId) ?? titleById.get(recordingId.toLowerCase());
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
              disabled={isClaiming}
              aria-busy={isClaiming}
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
