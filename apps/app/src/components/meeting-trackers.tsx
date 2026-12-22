// SPDX-License-Identifier: AGPL-3.0-only
// Keyword trackers (#4818, plan docs/plan/meetings.md L22): on a meeting's page a card of the tracked words that came up in it (how often, and the times of the lines, each a button that takes the
// transcript and the player there), and on the meetings page a weekly tool: the hits across the meetings the person reads, and, for an owner or an admin, the list of tracked words with add and
// remove. The counts are worked out by the kernel from the lines the person may read (a reader the published lines), so nothing here reads a line; no AI, nothing stored but the words an owner chose.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { TRACKER_TERMS_MAX, TRACKER_WEEKS_BACK_MAX } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  copyInsightsText,
  filterTrackerTerms,
  formatMeetingTrackerHits,
  formatWeeklyTrackerReport,
} from '../lib/meeting-insights-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// A sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const REFUSALS = ['TRACKER_TERM_TAKEN', 'TRACKER_MAX', 'TRACKER_TERM_NOT_FOUND'] as const;

export type TrackerRefusal = (typeof REFUSALS)[number];

const readErrorCode = (source: unknown): string | null => {
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) return null;
  try {
    const code = (source as { code?: unknown }).code;
    return typeof code === 'string' && code !== '' ? code : null;
  } catch {
    return null;
  }
};

/** Maps either top-level `error.code` or nested oRPC `error.data.code` to a known tracker refusal code. */
export const refusalOf = (error: unknown): TrackerRefusal | null => {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return null;
  const topCode = readErrorCode(error);
  const topMatch = topCode ? (REFUSALS.find((r) => r === topCode) ?? null) : null;
  if (topMatch) return topMatch;
  let data: unknown;
  try {
    data = (error as { data?: unknown }).data;
  } catch {
    return null;
  }
  const nestedCode = readErrorCode(data);
  return nestedCode ? (REFUSALS.find((r) => r === nestedCode) ?? null) : null;
};

const refreshAll = () => queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.key() });

const refreshHits = (meetingId: string) => queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.queryOptions({ input: { meetingId } }).queryKey });

/** What a meeting's card last saw of a signal (the redaction count, the transcript read time), so a change on another meeting never reads this one's counts again. */
export type TrackerMark = { meetingId: string; value: number };

/** A redaction on the same meeting since the card last looked: a first mount or a switch to another meeting is not one (#10078). */
export const redactionBumped = (prev: TrackerMark | null, meetingId: string, epoch: number): boolean =>
  prev !== null && prev.meetingId === meetingId && epoch > prev.value;

/** A new transcript read on the same meeting (a new transcription, a publish): not its first load, and not a switch to another meeting (#10078). */
export const transcriptReread = (prev: TrackerMark | null, meetingId: string, updatedAt: number): boolean =>
  prev !== null && prev.meetingId === meetingId && prev.value !== 0 && updatedAt !== 0 && updatedAt !== prev.value;

/** The longest tracked word, counted in characters (code points), as the kernel does. */
export const TRACKER_TERM_MAX_CHARS = 40;

// Characters that must never appear in a tracked term or rendered tracker label/title: controls, BiDi overrides/isolates,
// zero-width and invisible format marks, Hangul/Braille invisible fillers, rogue tag chars, and lone surrogates.
// Valid emoji ZWJ sequences (e.g. family emoji) and subdivision flag tag sequences (e.g. England flag) stay intact.
const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const TRACKER_SANITIZE_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}\uFE0F?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;

/** Strips controls, BiDi marks, invisible fillers, and lone surrogates, normalizes NFC, and collapses whitespace for safe plain-text display. */
export const sanitizeTrackerText = (raw: string): string => {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(TRACKER_SANITIZE_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  return cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '' ? '' : cleaned;
};

/** The word the add form may send: sanitized, NFC-normalized, non-empty, at most 40 code points; null when it may not be sent. */
export const trackerTermToAdd = (raw: string): string | null => {
  const cleaned = sanitizeTrackerText(raw);
  if (cleaned === '' || Array.from(cleaned).length > TRACKER_TERM_MAX_CHARS) return null;
  return cleaned;
};

/** Clamps a week selector value to an integer in 0..TRACKER_WEEKS_BACK_MAX, defaulting non-finite inputs to 0. */
export const clampWeeksBack = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(TRACKER_WEEKS_BACK_MAX, Math.max(0, Math.trunc(parsed)));
};

/** Filters hit timestamps to finite non-negative numbers before passing them to clock() or onJump(). */
export const validHitSeconds = (seconds: unknown): number[] => {
  if (!Array.isArray(seconds)) return [];
  const out: number[] = [];
  for (const s of seconds) {
    if (typeof s === 'number' && Number.isFinite(s) && s >= 0) {
      out.push(s === 0 ? 0 : s);
    }
  }
  return out;
};

/** An Enter that only ends a Vietnamese (Telex, VNI) or other IME composition: it must not submit. */
export const isImeComposing = (composing: boolean, e: { keyCode?: number; nativeEvent?: unknown }): boolean =>
  composing || Boolean((e.nativeEvent as { isComposing?: boolean } | undefined)?.isComposing) || e.keyCode === 229;

type AlertSetVars = {
  on: boolean;
  language: 'en' | 'vi';
  orgSlug: string;
  cacheEpoch: number;
  epoch: number;
  reqId: number;
};

/** The member's own switch for the alert when a tracked word comes up in a new meeting they read (#4873): off by default, theirs alone, no AI. A failed save shows its message and leaves the switch where it was. */
function AlertSwitch({ scopeSlug, activeOrgRef }: { scopeSlug: string; activeOrgRef: RefObject<string> }) {
  const t = useTranslations('meetings.trackers');
  // The mail follows the language of the app the member turned the alert on in.
  const language: 'en' | 'vi' = useLocale() === 'en' ? 'en' : 'vi';
  const state = useQuery({ ...orpc.meetings.tracker.alertGet.queryOptions({ input: {} }), ...READ_ONCE });
  const mountedRef = useRef(true);
  const activeSlugRef = useRef(scopeSlug);
  activeSlugRef.current = scopeSlug;
  const scopeEpochRef = useRef(0);
  const prevSlugRef = useRef(scopeSlug);
  // A second click before React re-renders the disabled box sends no second save.
  const togglingRef = useRef(false);
  const toggleReqRef = useRef(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      toggleReqRef.current += 1;
      togglingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevSlugRef.current !== scopeSlug) {
      prevSlugRef.current = scopeSlug;
      scopeEpochRef.current += 1;
      toggleReqRef.current += 1;
      togglingRef.current = false;
      setSaving(false);
      setSaveError(null);
    }
  }, [scopeSlug]);

  const isCurrentScope = (orgSlug: string, epoch: number) =>
    mountedRef.current && activeSlugRef.current === orgSlug && scopeEpochRef.current === epoch;
  const isSameOrgCache = (orgSlug: string, cacheEpoch: number) =>
    activeOrgRef.current === orgSlug && getCacheEpoch(queryClient) === cacheEpoch;

  const set = useMutation({
    mutationFn: ({ on, language: lang }: AlertSetVars) => orpc.meetings.tracker.alertSet.call({ on, language: lang }),
    onSuccess: (_data, vars) => {
      // Keep the 5-minute READ_ONCE cache fresh when the member navigates within the same org, but never invalidate after an org switch.
      if (!isSameOrgCache(vars.orgSlug, vars.cacheEpoch)) return;
      return queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.alertGet.key() });
    },
    onError: (error, vars) => {
      if (!isCurrentScope(vars.orgSlug, vars.epoch)) return;
      setSaveError(error);
    },
    onSettled: (_data, _error, vars) => {
      if (toggleReqRef.current === vars.reqId) {
        togglingRef.current = false;
      }
      if (isCurrentScope(vars.orgSlug, vars.epoch) && toggleReqRef.current === vars.reqId) {
        setSaving(false);
      }
    },
  });
  if (state.isLoading || state.isError || !state.data) return null;
  return (
    <section className="space-y-1 border-t pt-3">
      <label className="flex items-start gap-2 text-sm max-md:min-h-11" data-testid="tracker-alert-label">
        <input
          type="checkbox"
          className="mt-1"
          checked={state.data.on}
          disabled={saving}
          onChange={(e) => {
            if (togglingRef.current || saving) return;
            const reqId = ++toggleReqRef.current;
            togglingRef.current = true;
            setSaving(true);
            setSaveError(null);
            set.mutate({
              on: e.target.checked,
              language,
              orgSlug: activeSlugRef.current,
              cacheEpoch: getCacheEpoch(queryClient),
              epoch: scopeEpochRef.current,
              reqId,
            });
          }}
        />
        <span>
          <span className="font-medium">{t('alertLabel')}</span>
          <span className="block text-xs text-muted-foreground">{t('alertHint')}</span>
        </span>
      </label>
      {saveError !== null && saveError !== undefined ? <ErrorText>{errorMessage(saveError)}</ErrorText> : null}
    </section>
  );
}

/** The card of a meeting's page: the tracked words that came up in it. Absent when no word is tracked, none came up, or the read failed (as after the text retention date). */
export function MeetingTrackerHits({ meetingId, onJump, redactedEpoch = 0 }: { meetingId: string; onJump: (seconds: number) => void; redactedEpoch?: number }) {
  const t = useTranslations('meetings.trackers');
  const [termFilter, setTermFilter] = useState('');
  const composingRef = useRef(false);
  const copy = useCopyFeedback(copyInsightsText);
  const resetCopy = copy.reset;
  useEffect(() => {
    composingRef.current = false;
    setTermFilter('');
    resetCopy();
  }, [meetingId, resetCopy]);
  const query = useQuery({ ...orpc.meetings.tracker.hits.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  // Each read of the counts leaves an audit row, so only this meeting's counts are read again, and only on a real change to its lines (#10078).
  // A redaction changes the lines, so the counts are read again; a mount or a switch to another meeting is not a redaction.
  const epochSeen = useRef<TrackerMark | null>(null);
  useEffect(() => {
    if (redactionBumped(epochSeen.current, meetingId, redactedEpoch)) void refreshHits(meetingId);
    epochSeen.current = { meetingId, value: redactedEpoch };
  }, [meetingId, redactedEpoch]);
  // So does a new transcript read (a new transcription, a publish): the counts follow the lines the transcript panel shows, with no read of their own on the first load or on a switch to another meeting.
  const transcript = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const seen = useRef<TrackerMark | null>(null);
  useEffect(() => {
    if (transcriptReread(seen.current, meetingId, transcript.dataUpdatedAt)) void refreshHits(meetingId);
    seen.current = { meetingId, value: transcript.dataUpdatedAt };
  }, [meetingId, transcript.dataUpdatedAt]);
  if (query.error || !query.data || query.data.hits.length === 0) return null;

  const hits = query.data.hits;
  const showFilter = hits.length >= 2;
  const visibleHits = showFilter ? filterTrackerTerms(hits, termFilter) : hits;
  const segments = transcript.data?.segments ?? [];
  const copyText = formatMeetingTrackerHits(visibleHits, segments, clock, {
    title: t('title'),
    times: (count) => t('times', { count }),
    more: t('more'),
  });

  return (
    <Card data-testid="meeting-tracker-hits">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">
          {t('title')}
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          {showFilter && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                type="search"
                aria-label={t('filterLabel')}
                placeholder={t('filterPlaceholder')}
                value={termFilter}
                maxLength={60}
                onChange={(e) => setTermFilter(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onBlur={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !isImeComposing(composingRef.current, e) && termFilter !== '') {
                    e.preventDefault();
                    setTermFilter('');
                  }
                }}
                className="h-8 w-56 max-md:min-h-11"
                data-testid="tracker-hits-filter"
              />
              {termFilter !== '' && (
                <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setTermFilter('')} data-testid="tracker-hits-filter-clear">
                  {t('filterClear')}
                </Button>
              )}
            </div>
          )}
          <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={copyText === ''} onClick={() => copy.run(copyText)} data-testid="tracker-hits-copy">
            {copy.state === 'copied' ? t('copiedHits') : t('copyHits')}
          </Button>
          <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="tracker-hits-copy-status">
            {copy.state === 'copied' ? t('copiedHitsStatus') : copy.state === 'failed' ? t('copyFailed') : null}
          </span>
        </div>
        {visibleHits.length === 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="tracker-hits-filter-empty">
            <span>{t('filterEmpty')}</span>
            <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setTermFilter('')} data-testid="tracker-hits-filter-reset">
              {t('filterReset')}
            </Button>
          </div>
        ) : (
          <ul className="divide-y">
            {visibleHits.map((h) => (
              <li key={h.id} className="space-y-1 py-2 text-sm" data-testid="tracker-hit">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-medium">{sanitizeTrackerText(h.term)}</span>
                  <span className="text-xs text-muted-foreground">{t('times', { count: h.count })}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1 text-xs">
                  {validHitSeconds(h.seconds).map((s, idx) => (
                    <button key={`${s}-${idx}`} type="button" className="rounded border px-1.5 py-0.5 font-mono underline max-md:min-h-11" aria-label={t('jump', { time: clock(s) })} onClick={() => onJump(s)}>
                      {clock(s)}
                    </button>
                  ))}
                  {h.more && <span className="text-muted-foreground">{t('more')}</span>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

type AddTermVars = {
  term: string;
  orgSlug: string;
  cacheEpoch: number;
  epoch: number;
  reqId: number;
};

type RemoveTermVars = {
  termId: string;
  orgSlug: string;
  cacheEpoch: number;
  epoch: number;
};

type TermFailure = {
  source: 'add' | 'remove';
  error: unknown;
};

// The owner's and the admin's list of tracked words, with add and remove.
function TermEditor({ scopeSlug, activeOrgRef }: { scopeSlug: string; activeOrgRef: RefObject<string> }) {
  const t = useTranslations('meetings.trackers');
  const tc = useTranslations('common');
  const editorId = useId();
  const headingId = `${editorId}-heading`;
  const hintId = `${editorId}-hint`;
  const errorId = `${editorId}-error`;
  const list = useQuery(orpc.meetings.tracker.list.queryOptions({ input: {} }));
  const [term, setTerm] = useState('');
  // Only the latest failure shows: a start of an add or a remove, or an edit of the word, clears the one before.
  const [failureState, setFailureState] = useState<TermFailure | null>(null);
  const mountedRef = useRef(true);
  const activeSlugRef = useRef(scopeSlug);
  activeSlugRef.current = scopeSlug;
  const scopeEpochRef = useRef(0);
  const prevSlugRef = useRef(scopeSlug);
  // Synchronous locks, so a double click or a double Enter before React re-renders sends one call.
  const addingRef = useRef(false);
  const addReqRef = useRef(0);
  const [adding, setAdding] = useState(false);
  const removingRef = useRef(new Set<string>());
  const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set());
  const retryingListRef = useRef(false);
  const retryListReqRef = useRef(0);
  const [retryingList, setRetryingList] = useState(false);
  const [lastListError, setLastListError] = useState<unknown>(null);
  const listRetryBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusListRetryRef = useRef(false);
  const composingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      addReqRef.current += 1;
      retryListReqRef.current += 1;
      addingRef.current = false;
      retryingListRef.current = false;
      focusListRetryRef.current = false;
      removingRef.current = new Set();
    };
  }, []);

  useEffect(() => {
    if (prevSlugRef.current !== scopeSlug) {
      prevSlugRef.current = scopeSlug;
      scopeEpochRef.current += 1;
      addReqRef.current += 1;
      retryListReqRef.current += 1;
      addingRef.current = false;
      retryingListRef.current = false;
      focusListRetryRef.current = false;
      removingRef.current = new Set();
      composingRef.current = false;
      setTerm('');
      setAdding(false);
      setRemoving(new Set());
      setRetryingList(false);
      setLastListError(null);
      setFailureState(null);
    }
  }, [scopeSlug]);

  useEffect(() => {
    if (list.error) {
      setLastListError(list.error);
    } else if (list.data !== undefined) {
      setLastListError(null);
    }
  }, [list.error, list.data]);

  useEffect(() => {
    if (focusListRetryRef.current && !retryingList && !list.isFetching) {
      focusListRetryRef.current = false;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (list.isError && (active === null || active === document.body || active === listRetryBtnRef.current)) {
        listRetryBtnRef.current?.focus();
      }
    }
  }, [retryingList, list.isFetching, list.isError]);

  const isCurrentScope = (orgSlug: string, epoch: number) =>
    mountedRef.current && activeSlugRef.current === orgSlug && scopeEpochRef.current === epoch;
  const isSameOrgCache = (orgSlug: string, cacheEpoch: number) =>
    activeOrgRef.current === orgSlug && getCacheEpoch(queryClient) === cacheEpoch;

  const add = useMutation({
    mutationFn: ({ term: submitted }: AddTermVars) => orpc.meetings.tracker.add.call({ term: submitted }),
    onSuccess: (_data, vars) => {
      if (isCurrentScope(vars.orgSlug, vars.epoch)) {
        // A word typed while this one was saving stays.
        setTerm((cur) => (trackerTermToAdd(cur) === vars.term ? '' : cur));
      }
      if (!isSameOrgCache(vars.orgSlug, vars.cacheEpoch)) return;
      return refreshAll();
    },
    onError: (error, vars) => {
      if (!isCurrentScope(vars.orgSlug, vars.epoch)) return;
      setFailureState({ source: 'add', error });
    },
    onSettled: (_data, _error, vars) => {
      if (addReqRef.current === vars.reqId) {
        addingRef.current = false;
      }
      if (isCurrentScope(vars.orgSlug, vars.epoch) && addReqRef.current === vars.reqId) {
        setAdding(false);
      }
    },
  });
  const settleRemove = (termId: string) => {
    removingRef.current.delete(termId);
    setRemoving(new Set(removingRef.current));
  };
  const remove = useMutation({
    mutationFn: ({ termId }: RemoveTermVars) => orpc.meetings.tracker.remove.call({ termId }),
    onSuccess: (_data, vars) => {
      if (!isSameOrgCache(vars.orgSlug, vars.cacheEpoch)) return;
      return refreshAll();
    },
    onError: (error, vars) => {
      if (!isCurrentScope(vars.orgSlug, vars.epoch)) return;
      setFailureState({ source: 'remove', error });
    },
    onSettled: (_data, _error, vars) => {
      if (!isCurrentScope(vars.orgSlug, vars.epoch)) return;
      settleRemove(vars.termId);
    },
  });
  const retryList = () => {
    if (retryingListRef.current || list.isFetching) return;
    const targetSlug = activeSlugRef.current;
    const targetEpoch = scopeEpochRef.current;
    const reqId = ++retryListReqRef.current;
    retryingListRef.current = true;
    focusListRetryRef.current = true;
    setLastListError((prev: unknown) => list.error ?? prev);
    setRetryingList(true);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(list.refetch({ cancelRefetch: false }));
    } catch {
      pending = Promise.resolve();
    }
    void pending.finally(() => {
      if (retryListReqRef.current === reqId) {
        retryingListRef.current = false;
      }
      if (isCurrentScope(targetSlug, targetEpoch) && retryListReqRef.current === reqId) {
        setRetryingList(false);
      }
    });
  };
  // Keep the error box and its Retry button mounted while a retry from an empty cache is in flight, so the editor never flashes 0/20 or drops focus.
  const activeListError = list.error ?? (retryingList ? lastListError : null);
  const showFullListError = list.data === undefined && (list.isError || (retryingList && activeListError !== null));
  if (showFullListError) {
    return (
      <section className="space-y-2" aria-labelledby={headingId} data-testid="tracker-words-error">
        <h3 id={headingId} className="text-sm font-medium">
          {t('title')}
        </h3>
        <ErrorText>{errorMessage(activeListError)}</ErrorText>
        <Button
          ref={listRetryBtnRef}
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={retryingList || list.isFetching}
          disabled={retryingList || list.isFetching}
          onClick={retryList}
          data-testid="tracker-list-retry"
        >
          {tc('retry')}
        </Button>
      </section>
    );
  }
  const terms = list.data?.terms ?? [];
  const full = terms.length >= TRACKER_TERMS_MAX;
  const toAdd = trackerTermToAdd(term);
  const failure = failureState?.error ?? null;
  const hasFailure = failure !== null && failure !== undefined;
  const hasAddFailure = hasFailure && failureState?.source === 'add';
  const refusal = hasFailure ? refusalOf(failure) : null;
  const inputInvalid = hasAddFailure || (term !== '' && toAdd === null);
  const describedBy = hasAddFailure ? `${hintId} ${errorId}` : hintId;
  const submit = () => {
    if (toAdd === null || full || addingRef.current || adding) return;
    const reqId = ++addReqRef.current;
    addingRef.current = true;
    setAdding(true);
    setFailureState(null);
    add.mutate({
      term: toAdd,
      orgSlug: activeSlugRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
      epoch: scopeEpochRef.current,
      reqId,
    });
  };
  const removeTerm = (termId: string) => {
    if (removingRef.current.has(termId)) return;
    removingRef.current.add(termId);
    setRemoving(new Set(removingRef.current));
    setFailureState(null);
    remove.mutate({
      termId,
      orgSlug: activeSlugRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
      epoch: scopeEpochRef.current,
    });
  };
  return (
    <section className="space-y-2" aria-labelledby={headingId}>
      <h3 id={headingId} className="text-sm font-medium">
        {t('words.title', { count: terms.length, max: TRACKER_TERMS_MAX })}
      </h3>
      <p id={hintId} className="text-xs text-muted-foreground">
        {t('words.hint')}
      </p>
      {list.isError && list.data !== undefined && (
        <div className="space-y-2" data-testid="tracker-words-error">
          <ErrorText>{errorMessage(list.error)}</ErrorText>
          <Button
            ref={listRetryBtnRef}
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={retryingList || list.isFetching}
            disabled={retryingList || list.isFetching}
            onClick={retryList}
            data-testid="tracker-list-retry"
          >
            {tc('retry')}
          </Button>
        </div>
      )}
      {terms.length > 0 && (
        <ul className="flex flex-wrap gap-2" data-testid="tracker-words">
          {terms.map((w) => {
            const safeTerm = sanitizeTrackerText(w.term);
            return (
              <li key={w.id} className="flex items-center gap-1 rounded-md border px-2 py-1 text-sm">
                <span>{safeTerm}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="max-md:min-h-11"
                  aria-label={t('words.remove', { term: safeTerm })}
                  loading={removing.has(w.id)}
                  disabled={removing.has(w.id)}
                  onClick={() => removeTerm(w.id)}
                >
                  {t('words.removeShort')}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (composingRef.current) return;
          submit();
        }}
      >
        <Input
          aria-label={t('words.label')}
          aria-invalid={inputInvalid || undefined}
          aria-describedby={describedBy}
          placeholder={t('words.placeholder')}
          value={term}
          maxLength={TRACKER_TERM_MAX_CHARS * 4}
          onChange={(e) => {
            setTerm(e.target.value);
            if (failureState !== null) setFailureState(null);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onBlur={() => {
            composingRef.current = false;
          }}
          onKeyDown={(e) => {
            // The Enter that ends a Vietnamese word in the IME picks the word; it does not add it.
            if (e.key === 'Enter' && isImeComposing(composingRef.current, e)) e.preventDefault();
          }}
          className="h-8 w-56 max-md:min-h-11"
          data-testid="tracker-term-input"
        />
        <Button type="submit" size="sm" className="max-md:min-h-11" loading={adding} disabled={toAdd === null || full || adding} data-testid="tracker-term-add">
          {t('words.add')}
        </Button>
      </form>
      {hasFailure ? <ErrorText id={errorId}>{refusal ? t(`errors.${refusal}`) : errorMessage(failure)}</ErrorText> : null}
    </section>
  );
}

/** The weekly tool of the meetings page: the hits across the meetings the person reads, and for an owner or an admin the list of words. */
export function TrackersWeek({ slug }: { slug: string }) {
  const t = useTranslations('meetings.trackers');
  const tc = useTranslations('common');
  const [prevSlug, setPrevSlug] = useState(slug);
  const [weeksBack, setWeeksBack] = useState(0);
  const [termFilter, setTermFilter] = useState('');
  const [retryingWeek, setRetryingWeek] = useState(false);
  const [lastWeekError, setLastWeekError] = useState<unknown>(null);
  // Reset org-scoped state synchronously on slug switch so the first render of the new org never queries the previous org's weeksBack.
  if (prevSlug !== slug) {
    setPrevSlug(slug);
    setWeeksBack(0);
    setTermFilter('');
    setRetryingWeek(false);
    setLastWeekError(null);
  }
  const composingRef = useRef(false);
  const copy = useCopyFeedback(copyInsightsText);
  const resetCopy = copy.reset;
  const safeWeeksBack = clampWeeksBack(weeksBack);
  const mountedRef = useRef(true);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeWeeksBackRef = useRef(safeWeeksBack);
  activeWeeksBackRef.current = safeWeeksBack;
  const weekScopeEpochRef = useRef(0);
  const prevSlugRef = useRef(slug);
  const prevWeeksBackRef = useRef(safeWeeksBack);
  const retryingWeekRef = useRef(false);
  const retryWeekReqRef = useRef(0);
  const weekRetryBtnRef = useRef<HTMLButtonElement | null>(null);
  const focusWeekRetryRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      weekScopeEpochRef.current += 1;
      retryWeekReqRef.current += 1;
      retryingWeekRef.current = false;
      focusWeekRetryRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      weekScopeEpochRef.current += 1;
      retryWeekReqRef.current += 1;
      retryingWeekRef.current = false;
      focusWeekRetryRef.current = false;
      composingRef.current = false;
      resetCopy();
    }
  }, [slug, resetCopy]);

  useEffect(() => {
    if (prevWeeksBackRef.current !== safeWeeksBack) {
      prevWeeksBackRef.current = safeWeeksBack;
      weekScopeEpochRef.current += 1;
      retryWeekReqRef.current += 1;
      retryingWeekRef.current = false;
      focusWeekRetryRef.current = false;
      composingRef.current = false;
      setTermFilter('');
      setRetryingWeek(false);
      setLastWeekError(null);
      resetCopy();
    }
  }, [safeWeeksBack, resetCopy]);

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const canEdit = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const orgScopedKeepPrevious = useMemo(() => createOrgScopedKeepPreviousData(queryClient, slug), [slug]);
  const week = useQuery({
    ...orpc.meetings.tracker.week.queryOptions({ input: { weeksBack: safeWeeksBack } }),
    ...READ_ONCE,
    placeholderData: orgScopedKeepPrevious,
  });

  useEffect(() => {
    if (week.error) {
      setLastWeekError(week.error);
    } else if (week.data !== undefined && !week.isPlaceholderData) {
      setLastWeekError(null);
    }
  }, [week.error, week.data, week.isPlaceholderData]);

  useEffect(() => {
    if (focusWeekRetryRef.current && !retryingWeek && !week.isFetching) {
      focusWeekRetryRef.current = false;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (week.error && (active === null || active === document.body || active === weekRetryBtnRef.current)) {
        weekRetryBtnRef.current?.focus();
      }
    }
  }, [retryingWeek, week.isFetching, week.error]);

  // Keep the error alert and its Retry button mounted while a retry is in flight so focus and busy state are preserved.
  const activeWeekError = week.error ?? (retryingWeek ? lastWeekError : null);
  // The week asked for failed: the earlier week's hits never show (or copy) under its error (#10078).
  const data = activeWeekError ? undefined : week.data;
  // Still the earlier week while the chosen one loads: shown, marked busy, not copyable.
  const stale = week.isPlaceholderData;
  const showFilter = Boolean(data && data.tracked > 0 && data.terms.length >= 2);
  const visibleTerms = data ? (showFilter ? filterTrackerTerms(data.terms, termFilter) : data.terms) : [];
  const reportText =
    data && !stale && data.tracked > 0 && visibleTerms.length > 0
      ? formatWeeklyTrackerReport(data, visibleTerms, {
          title: t('weekTitle'),
          range: t('range', { from: data.weekStart, to: data.weekEnd, meetings: data.meetings }),
          times: (count) => t('times', { count }),
          inMeeting: (count) => t('inMeeting', { count }),
          moreMeetings: (count) => t('moreMeetings', { count }),
          cut: t('cut'),
        })
      : '';

  const retryWeek = () => {
    if (retryingWeekRef.current || week.isFetching) return;
    const targetSlug = activeSlugRef.current;
    const targetWeeksBack = activeWeeksBackRef.current;
    const targetEpoch = weekScopeEpochRef.current;
    const reqId = ++retryWeekReqRef.current;
    retryingWeekRef.current = true;
    focusWeekRetryRef.current = true;
    setLastWeekError((prev: unknown) => week.error ?? prev);
    setRetryingWeek(true);
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(week.refetch({ cancelRefetch: false }));
    } catch {
      pending = Promise.resolve();
    }
    void pending.finally(() => {
      if (retryWeekReqRef.current === reqId) {
        retryingWeekRef.current = false;
      }
      if (
        mountedRef.current &&
        activeSlugRef.current === targetSlug &&
        activeWeeksBackRef.current === targetWeeksBack &&
        weekScopeEpochRef.current === targetEpoch &&
        retryWeekReqRef.current === reqId
      ) {
        setRetryingWeek(false);
      }
    });
  };

  return (
    <Card data-testid="trackers-week">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">
          {t('weekTitle')}
        </CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('weekDesc')}</span>
          <NativeSelect
            aria-label={t('week')}
            className="max-md:min-h-11"
            value={String(safeWeeksBack)}
            onChange={(e) => setWeeksBack(clampWeeksBack(e.target.value))}
            data-testid="trackers-week-select"
          >
            {Array.from({ length: TRACKER_WEEKS_BACK_MAX + 1 }, (_, back) => (
              <NativeSelectOption key={back} value={String(back)}>
                {back === 0 ? t('thisWeek') : back === 1 ? t('lastWeek') : t('weeksAgo', { count: back })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {activeWeekError ? (
          <div className="space-y-2" data-testid="trackers-week-error">
            <ErrorText>{errorMessage(activeWeekError)}</ErrorText>
            <Button
              ref={weekRetryBtnRef}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={retryingWeek || week.isFetching}
              disabled={retryingWeek || week.isFetching}
              onClick={retryWeek}
              data-testid="trackers-week-retry"
            >
              {tc('retry')}
            </Button>
          </div>
        ) : null}
        {data && (
          <section className="space-y-2" aria-label={t('week')} aria-busy={stale} data-testid="trackers-week-section">
            <p className="text-xs text-muted-foreground" data-testid="trackers-range">
              {t('range', { from: data.weekStart, to: data.weekEnd, meetings: data.meetings })}
            </p>
            {data.tracked === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="trackers-none-tracked">
                {canEdit ? t('noneTrackedOwner') : t('noneTracked')}
              </p>
            ) : data.terms.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="trackers-empty">
                {t('noHits')}
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  {showFilter && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Input
                        type="search"
                        aria-label={t('filterLabel')}
                        placeholder={t('filterPlaceholder')}
                        value={termFilter}
                        maxLength={60}
                        onChange={(e) => setTermFilter(e.target.value)}
                        onCompositionStart={() => {
                          composingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          composingRef.current = false;
                        }}
                        onBlur={() => {
                          composingRef.current = false;
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && !isImeComposing(composingRef.current, e) && termFilter !== '') {
                            e.preventDefault();
                            setTermFilter('');
                          }
                        }}
                        className="h-8 w-56 max-md:min-h-11"
                        data-testid="trackers-week-filter"
                      />
                      {termFilter !== '' && (
                        <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setTermFilter('')} data-testid="trackers-week-filter-clear">
                          {t('filterClear')}
                        </Button>
                      )}
                    </div>
                  )}
                  <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={stale || reportText === ''} onClick={() => copy.run(reportText)} data-testid="trackers-week-copy">
                    {copy.state === 'copied' ? t('copiedWeekReport') : t('copyWeekReport')}
                  </Button>
                  <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="trackers-week-copy-status">
                    {copy.state === 'copied' ? t('copiedWeekReportStatus') : copy.state === 'failed' ? t('copyFailed') : null}
                  </span>
                </div>
                {visibleTerms.length === 0 ? (
                  <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="trackers-week-filter-empty">
                    <span>{t('filterEmpty')}</span>
                    <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setTermFilter('')} data-testid="trackers-week-filter-reset">
                      {t('filterReset')}
                    </Button>
                  </div>
                ) : (
                  <ul className="divide-y" data-testid="trackers-terms">
                    {visibleTerms.map((w) => (
                      <li key={w.id} className="space-y-1 py-2 text-sm" data-testid="trackers-term">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="font-medium">{sanitizeTrackerText(w.term)}</span>
                          <span className="text-xs text-muted-foreground">{t('times', { count: w.count })}</span>
                        </div>
                        <ul className="space-y-0.5 text-xs">
                          {w.meetings.map((m) => (
                            <li key={m.meetingId}>
                              <Link to="/$slug/meetings/$id" params={{ slug, id: m.meetingId }} className={`text-link underline ${PHONE_TARGET}`}>
                                {sanitizeTrackerText(m.title)}
                              </Link>
                              <span className="text-muted-foreground"> {t('inMeeting', { count: m.count })}</span>
                            </li>
                          ))}
                          {w.moreMeetings > 0 && <li className="text-muted-foreground">{t('moreMeetings', { count: w.moreMeetings })}</li>}
                        </ul>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
            {data.cut && <p className="text-xs text-muted-foreground">{t('cut')}</p>}
          </section>
        )}
        {canEdit && <TermEditor key={`editor-${slug}`} scopeSlug={slug} activeOrgRef={activeSlugRef} />}
        <AlertSwitch key={`alert-${slug}`} scopeSlug={slug} activeOrgRef={activeSlugRef} />
      </CardContent>
    </Card>
  );
}
