// SPDX-License-Identifier: AGPL-3.0-only
// What the transcript's line buttons do for highlights (#4819): the marks of a meeting, the click that adds the caller's own mark or takes it away (Shift and a click marks a range), and the words of a
// refusal. Kept apart from the highlights card so the transcript panel can use it without importing the card (which imports the transcript's clock).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { ownSingleAt, rangeBetween } from '../lib/highlights.ts';

const REFUSALS = ['HIGHLIGHT_LIMIT', 'HIGHLIGHT_NOT_ANCHORED'] as const;

export const refusalOf = (error: unknown): (typeof REFUSALS)[number] | null => {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return null;
  let code: unknown;
  try {
    code = (error as { code?: unknown }).code;
  } catch {
    return null;
  }
  if (typeof code !== 'string') return null;
  return REFUSALS.find((r) => r === code) ?? null;
};

function highlightListQueryKey(meetingId: string): readonly unknown[] {
  const listNode = orpc.meetings.highlight.list as {
    queryKey?: (opts: { input: { meetingId: string } }) => unknown;
    queryOptions?: (opts: { input: { meetingId: string } }) => { queryKey?: unknown };
  };
  if (typeof listNode.queryKey === 'function') {
    const key = listNode.queryKey({ input: { meetingId } });
    if (Array.isArray(key)) return key;
  }
  if (typeof listNode.queryOptions === 'function') {
    const key = listNode.queryOptions({ input: { meetingId } })?.queryKey;
    if (Array.isArray(key)) return key;
  }
  return orpc.meetings.highlight.key();
}

export const refreshHighlights = (meetingId?: string, expectedCacheEpoch?: number): Promise<void> => {
  if (expectedCacheEpoch !== undefined && getCacheEpoch(queryClient) !== expectedCacheEpoch) {
    return Promise.resolve();
  }
  if (meetingId === undefined) {
    return queryClient.invalidateQueries({ queryKey: orpc.meetings.highlight.key() });
  }
  const scopedMeetingId = typeof meetingId === 'string' ? meetingId.trim() : '';
  if (scopedMeetingId.length === 0) {
    return Promise.resolve();
  }
  return queryClient.invalidateQueries({ queryKey: highlightListQueryKey(scopedMeetingId) });
};

export function useHighlights(meetingId: string) {
  const trimmedMeetingId = typeof meetingId === 'string' ? meetingId.trim() : '';
  return useQuery({
    ...orpc.meetings.highlight.list.queryOptions({ input: { meetingId: trimmedMeetingId } }),
    enabled: trimmedMeetingId.length > 0,
  });
}

type HighlightMutationScope = {
  targetMeetingId: string;
  epoch: number;
  cacheEpoch: number;
};

/**
 * The marks of a meeting and what a click on a line's button does: a click marks that line, or takes the caller's own single-line mark away; Shift and a click marks everything from the line last clicked
 * to this one. One request at a time, so a double click is one click.
 */
export function useLineMarks(meetingId: string) {
  const trimmedMeetingId = typeof meetingId === 'string' ? meetingId.trim() : '';
  const list = useHighlights(trimmedMeetingId);
  const last = useRef<{ meetingId: string; second: number } | null>(null);
  const activeMeetingIdRef = useRef(trimmedMeetingId);
  activeMeetingIdRef.current = trimmedMeetingId;
  const scopeEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const [errorState, setErrorState] = useState<{ meetingId: string; error: unknown } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  const isCurrentScope = (vars: HighlightMutationScope): boolean =>
    mountedRef.current &&
    vars.targetMeetingId === activeMeetingIdRef.current &&
    vars.epoch === scopeEpochRef.current &&
    getCacheEpoch(queryClient) === vars.cacheEpoch;

  const releaseInFlight = (vars: HighlightMutationScope): void => {
    if (vars.targetMeetingId === activeMeetingIdRef.current && vars.epoch === scopeEpochRef.current) {
      inFlightRef.current = false;
    }
  };

  const add = useMutation({
    mutationFn: (
      vars: HighlightMutationScope & { startSeconds: number; endSeconds: number; anchorSecond: number },
    ) =>
      orpc.meetings.highlight.add.call({
        meetingId: vars.targetMeetingId,
        startSeconds: vars.startSeconds,
        endSeconds: vars.endSeconds,
      }),
    onSuccess: (_res, vars) => {
      if (isCurrentScope(vars)) {
        last.current = { meetingId: vars.targetMeetingId, second: vars.anchorSecond };
      }
      return refreshHighlights(vars.targetMeetingId, vars.cacheEpoch);
    },
    onError: (err, vars) => {
      if (!isCurrentScope(vars)) return;
      setErrorState({ meetingId: vars.targetMeetingId, error: err });
    },
    onSettled: (_data, _err, vars) => {
      releaseInFlight(vars);
    },
  });
  const remove = useMutation({
    mutationFn: (vars: HighlightMutationScope & { highlightId: string }) =>
      orpc.meetings.highlight.remove.call({
        meetingId: vars.targetMeetingId,
        highlightId: vars.highlightId,
      }),
    onSuccess: (_res, vars) => {
      if (isCurrentScope(vars)) {
        last.current = null;
      }
      return refreshHighlights(vars.targetMeetingId, vars.cacheEpoch);
    },
    onError: (err, vars) => {
      if (!isCurrentScope(vars)) return;
      setErrorState({ meetingId: vars.targetMeetingId, error: err });
    },
    onSettled: (_data, _err, vars) => {
      releaseInFlight(vars);
    },
  });
  const addResetRef = useRef(add.reset);
  addResetRef.current = add.reset;
  const removeResetRef = useRef(remove.reset);
  removeResetRef.current = remove.reset;
  useEffect(() => {
    scopeEpochRef.current += 1;
    inFlightRef.current = false;
    last.current = null;
    setErrorState(null);
    addResetRef.current();
    removeResetRef.current();
  }, [trimmedMeetingId]);

  const highlights = Array.isArray(list.data?.highlights) ? list.data.highlights : [];
  const busy =
    (add.isPending && add.variables?.targetMeetingId === trimmedMeetingId) ||
    (remove.isPending && remove.variables?.targetMeetingId === trimmedMeetingId);
  const error = errorState?.meetingId === trimmedMeetingId ? errorState.error : null;
  const click = (startSeconds: number, shift: boolean) => {
    if (!trimmedMeetingId) return;
    if (typeof startSeconds !== 'number' || !Number.isFinite(startSeconds) || startSeconds < 0) return;
    if (busy || inFlightRef.current) return;
    setErrorState(null);
    const anchorSecond = Math.floor(startSeconds) || 0;
    const epoch = scopeEpochRef.current;
    const cacheEpoch = getCacheEpoch(queryClient);
    const from = last.current && last.current.meetingId === trimmedMeetingId ? last.current.second : null;
    inFlightRef.current = true;
    if (shift && from !== null) {
      add.mutate({
        targetMeetingId: trimmedMeetingId,
        epoch,
        cacheEpoch,
        ...rangeBetween(from, startSeconds),
        anchorSecond,
      });
      return;
    }
    const own = ownSingleAt(highlights, startSeconds);
    if (own && typeof own.id === 'string' && own.id.trim().length > 0) {
      // Taking a mark away is not a place to start a range from.
      remove.mutate({
        targetMeetingId: trimmedMeetingId,
        epoch,
        cacheEpoch,
        highlightId: own.id,
      });
    } else {
      add.mutate({
        targetMeetingId: trimmedMeetingId,
        epoch,
        cacheEpoch,
        ...rangeBetween(startSeconds, startSeconds),
        anchorSecond,
      });
    }
  };
  return { highlights, busy, error, click };
}

export function MarkError({ error }: { error: unknown }) {
  const t = useTranslations('meetings.highlights');
  if (!error) return null;
  const refusal = refusalOf(error);
  let fallbackMessage: string | null = null;
  if (!refusal) {
    try {
      fallbackMessage = errorMessage(error);
    } catch {
      fallbackMessage = errorMessage(null);
    }
  }
  return <ErrorText>{refusal ? t(`errors.${refusal}`) : fallbackMessage}</ErrorText>;
}
