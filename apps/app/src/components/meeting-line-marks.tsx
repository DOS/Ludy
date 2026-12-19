// SPDX-License-Identifier: AGPL-3.0-only
// What the transcript's line buttons do for highlights (#4819): the marks of a meeting, the click that adds the caller's own mark or takes it away (Shift and a click marks a range), and the words of a
// refusal. Kept apart from the highlights card so the transcript panel can use it without importing the card (which imports the transcript's clock).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ownSingleAt, rangeBetween } from '../lib/highlights.ts';

const REFUSALS = ['HIGHLIGHT_LIMIT', 'HIGHLIGHT_NOT_ANCHORED'] as const;

const refusalOf = (error: unknown): (typeof REFUSALS)[number] | null => {
  const code = (error as { code?: unknown } | null)?.code;
  return REFUSALS.find((r) => r === code) ?? null;
};

export const refreshHighlights = () => queryClient.invalidateQueries({ queryKey: orpc.meetings.highlight.key() });

export function useHighlights(meetingId: string) {
  return useQuery(orpc.meetings.highlight.list.queryOptions({ input: { meetingId } }));
}

/**
 * The marks of a meeting and what a click on a line's button does: a click marks that line, or takes the caller's own single-line mark away; Shift and a click marks everything from the line last clicked
 * to this one. One request at a time, so a double click is one click.
 */
export function useLineMarks(meetingId: string) {
  const list = useHighlights(meetingId);
  const last = useRef<{ meetingId: string; second: number } | null>(null);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const scopeEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const [errorState, setErrorState] = useState<{ meetingId: string; error: unknown } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const add = useMutation({
    mutationFn: (vars: { targetMeetingId: string; epoch: number; startSeconds: number; endSeconds: number; anchorSecond: number }) =>
      orpc.meetings.highlight.add.call({
        meetingId: vars.targetMeetingId,
        startSeconds: vars.startSeconds,
        endSeconds: vars.endSeconds,
      }),
    onSuccess: (_res, vars) => {
      if (mountedRef.current && vars.targetMeetingId === activeMeetingIdRef.current && vars.epoch === scopeEpochRef.current) {
        last.current = { meetingId: vars.targetMeetingId, second: vars.anchorSecond };
      }
      return refreshHighlights();
    },
    onError: (err, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== activeMeetingIdRef.current || vars.epoch !== scopeEpochRef.current) {
        return;
      }
      setErrorState({ meetingId: vars.targetMeetingId, error: err });
    },
  });
  const remove = useMutation({
    mutationFn: (vars: { targetMeetingId: string; epoch: number; highlightId: string }) =>
      orpc.meetings.highlight.remove.call({
        meetingId: vars.targetMeetingId,
        highlightId: vars.highlightId,
      }),
    onSuccess: () => refreshHighlights(),
    onError: (err, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== activeMeetingIdRef.current || vars.epoch !== scopeEpochRef.current) {
        return;
      }
      setErrorState({ meetingId: vars.targetMeetingId, error: err });
    },
  });
  const addResetRef = useRef(add.reset);
  addResetRef.current = add.reset;
  const removeResetRef = useRef(remove.reset);
  removeResetRef.current = remove.reset;
  useEffect(() => {
    scopeEpochRef.current += 1;
    last.current = null;
    setErrorState(null);
    addResetRef.current();
    removeResetRef.current();
  }, [meetingId]);

  const highlights = list.data?.highlights ?? [];
  const busy =
    (add.isPending && add.variables?.targetMeetingId === meetingId) ||
    (remove.isPending && remove.variables?.targetMeetingId === meetingId);
  const error = errorState?.meetingId === meetingId ? errorState.error : null;
  const click = (startSeconds: number, shift: boolean) => {
    if (busy) return;
    setErrorState(null);
    const anchorSecond = Math.floor(startSeconds);
    const from = last.current && last.current.meetingId === meetingId ? last.current.second : null;
    if (shift && from !== null) {
      add.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, ...rangeBetween(from, startSeconds), anchorSecond });
      return;
    }
    const own = ownSingleAt(highlights, startSeconds);
    if (own) {
      // Taking a mark away is not a place to start a range from.
      remove.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, highlightId: own.id });
    } else {
      add.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, ...rangeBetween(startSeconds, startSeconds), anchorSecond });
    }
  };
  return { highlights, busy, error, click };
}

export function MarkError({ error }: { error: unknown }) {
  const t = useTranslations('meetings.highlights');
  if (!error) return null;
  const refusal = refusalOf(error);
  return <ErrorText>{refusal ? t(`errors.${refusal}`) : errorMessage(error)}</ErrorText>;
}
