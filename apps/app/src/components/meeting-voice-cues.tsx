// SPDX-License-Identifier: AGPL-3.0-only
// "Lệnh đã nói với Vy" (#4807, plan docs/plan/meetings.md L24): when people said "Vy ơi, ghi lại ..." in the meeting, the recorder's own click finds those cues in the transcript (by code, no AI) and drafts one
// action item for each, marked "Nói với Vy" and citing the second it was said. Nothing is published or made a task from here; the recorder confirms each item as any other Vy item. Shown to the recorder
// when the meeting has a transcript.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { VoiceCueDrafted } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';

// The same query, with the same cache entry, as the transcript panel: a sensitive read that leaves one audit row, so no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

type VoiceCueMutationVars = {
  meetingId: string;
  orgScope: string;
  startedOrgSlug: string | null;
  seq: number;
};

function clampVoiceCueCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function resolveVoiceCueOrgScope(orgSlug: string | undefined, orgData: unknown): string {
  if (typeof orgSlug === 'string' && orgSlug.trim() !== '') return orgSlug.trim();
  const currentOrg = (getCurrentOrg() ?? '').trim();
  if (orgData !== null && typeof orgData === 'object') {
    const record = orgData as { slug?: unknown; orgId?: unknown; id?: unknown };
    const slug = typeof record.slug === 'string' ? record.slug.trim() : '';
    const id =
      typeof record.orgId === 'string' && record.orgId.trim() !== ''
        ? record.orgId.trim()
        : typeof record.id === 'string' && record.id.trim() !== ''
          ? record.id.trim()
          : '';
    if (slug !== '') return currentOrg !== '' && currentOrg !== slug ? `${slug}\u0000${currentOrg}` : slug;
    if (id !== '') return currentOrg !== '' ? `${id}\u0000${currentOrg}` : id;
  }
  return currentOrg;
}

function isSameOrgOrInitialHydration(prevOrg: string, nextOrg: string): boolean {
  if (prevOrg === nextOrg) return true;
  return prevOrg === '' && nextOrg !== '';
}

function canInvalidateForOrg(
  sentOrgScope: string,
  startedOrgSlug: string | null,
  currentOrgScope: string,
): boolean {
  if (startedOrgSlug !== getCurrentOrg()) return false;
  return isSameOrgOrInitialHydration(sentOrgScope, currentOrgScope);
}

/** What one click did, in words: the items added, then what was left out and why. */
export function useVoiceCueSummary() {
  const t = useTranslations('meetings.results.voiceCues');
  return (r: VoiceCueDrafted): string => {
    const found = clampVoiceCueCount(r.found);
    const created = clampVoiceCueCount(r.created);
    const duplicate = clampVoiceCueCount(r.duplicate);
    const empty = clampVoiceCueCount(r.empty);
    const full = clampVoiceCueCount(r.full);
    if (found === 0) return t('none');
    const parts = [created > 0 ? t('created', { count: created }) : t('nothingNew')];
    const left = [
      duplicate > 0 ? t('duplicate', { count: duplicate }) : '',
      empty > 0 ? t('empty', { count: empty }) : '',
      full > 0 ? t('full', { count: full }) : '',
    ].filter((x) => x !== '');
    if (left.length > 0) parts.push(t('left', { list: left.join(', ') }));
    return parts.join(' ');
  };
}

export function MeetingVoiceCues({ meetingId, orgSlug }: { meetingId: string; orgSlug?: string | undefined }) {
  const t = useTranslations('meetings.results.voiceCues');
  const summary = useVoiceCueSummary();
  const normalizedOrgSlug = typeof orgSlug === 'string' ? orgSlug.trim() : '';
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: normalizedOrgSlug === '',
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const orgScope = resolveVoiceCueOrgScope(normalizedOrgSlug || undefined, orgQuery.data);

  const transcript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const [trackedScope, setTrackedScope] = useState<{ meetingId: string; orgScope: string }>({ meetingId, orgScope });
  const [scopeEpoch, setScopeEpoch] = useState(0);
  const [done, setDone] = useState<VoiceCueDrafted | null>(null);
  const [visibleError, setVisibleError] = useState<unknown>(null);
  const [pendingEpoch, setPendingEpoch] = useState<number | null>(null);

  const scopeChanged =
    trackedScope.meetingId !== meetingId || !isSameOrgOrInitialHydration(trackedScope.orgScope, orgScope);
  const effectiveEpoch = scopeChanged ? scopeEpoch + 1 : scopeEpoch;

  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const activeOrgScopeRef = useRef(orgScope);
  activeOrgScopeRef.current = orgScope;
  const prevEffectEpochRef = useRef(effectiveEpoch);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);

  const isCurrentRequest = (vars: VoiceCueMutationVars): boolean =>
    mountedRef.current &&
    activeMeetingIdRef.current === vars.meetingId &&
    isSameOrgOrInitialHydration(vars.orgScope, activeOrgScopeRef.current) &&
    vars.startedOrgSlug === getCurrentOrg() &&
    reqSeqRef.current === vars.seq;

  const find = useMutation<VoiceCueDrafted, unknown, VoiceCueMutationVars>({
    mutationFn: (vars) => orpc.meetings.voiceCue.draft.call({ meetingId: vars.meetingId }),
    onSuccess: (result, vars) => {
      // The server already drafted the items; invalidate only the mutated meeting's READ_ONCE results cache while still in the same org.
      if (canInvalidateForOrg(vars.orgScope, vars.startedOrgSlug, activeOrgScopeRef.current)) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.results.get.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey,
        });
      }
      if (!isCurrentRequest(vars)) return;
      setDone(result);
      setVisibleError(null);
    },
    onError: (err, vars) => {
      if (!isCurrentRequest(vars)) return;
      setDone(null);
      setVisibleError(err);
    },
    onSettled: (_data, _err, vars) => {
      if (
        reqSeqRef.current === vars.seq &&
        activeMeetingIdRef.current === vars.meetingId &&
        isSameOrgOrInitialHydration(vars.orgScope, activeOrgScopeRef.current)
      ) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setPendingEpoch(null);
        }
      }
    },
  });

  const resetFindRef = useRef(find.reset);
  resetFindRef.current = find.reset;

  if (scopeChanged) {
    setTrackedScope({ meetingId, orgScope });
    setScopeEpoch((e) => e + 1);
    setDone(null);
    setVisibleError(null);
    setPendingEpoch(null);
  } else if (trackedScope.orgScope === '' && orgScope !== '') {
    setTrackedScope({ meetingId, orgScope });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevEffectEpochRef.current === scopeEpoch) return;
    prevEffectEpochRef.current = scopeEpoch;
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    resetFindRef.current();
    setDone(null);
    setVisibleError(null);
    setPendingEpoch(null);
  }, [scopeEpoch]);

  const isPending = pendingEpoch === effectiveEpoch;

  const handleFind = () => {
    if (!mountedRef.current || inFlightRef.current || isPending) return;
    if (activeMeetingIdRef.current !== meetingId || activeOrgScopeRef.current !== orgScope) return;
    const reqMeetingId = meetingId;
    const reqOrgScope = orgScope;
    const startedOrgSlug = getCurrentOrg();
    const seq = ++reqSeqRef.current;
    inFlightRef.current = true;
    setPendingEpoch(effectiveEpoch);
    setDone(null);
    setVisibleError(null);
    try {
      find.mutate({ meetingId: reqMeetingId, orgScope: reqOrgScope, startedOrgSlug, seq });
    } catch (err) {
      if (
        reqSeqRef.current === seq &&
        activeMeetingIdRef.current === reqMeetingId &&
        isSameOrgOrInitialHydration(reqOrgScope, activeOrgScopeRef.current)
      ) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setPendingEpoch(null);
          setVisibleError(err);
        }
      }
    }
  };

  // Nothing to look in until the meeting has a transcript.
  if (transcript.error || (transcript.data?.segments.length ?? 0) === 0) return null;
  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="voice-cues">
      <p className="text-sm font-medium">{t('title')}</p>
      <p className="text-xs text-muted-foreground">{t('desc')}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        loading={isPending}
        disabled={isPending}
        aria-busy={isPending}
        onClick={handleFind}
        data-testid="voice-cues-find"
      >
        {t('find')}
      </Button>
      {done && (
        <p role="status" aria-live="polite" aria-atomic="true" className="text-sm" data-testid="voice-cues-done">
          {summary(done)}
        </p>
      )}
      {visibleError !== null && <ErrorText>{errorMessage(visibleError)}</ErrorText>}
    </div>
  );
}
