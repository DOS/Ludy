// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slices 1 and 2): after the recorder fixes one word on a draft line, Slice 1 offers the other draft lines holding that exact word (ticked by default),
// and Slice 2 offers one metered click for the recorder's own Vy to suggest up to 5 look-alike mishearing tokens (listed unticked, applying with the recorder's own `to`) plus adding `to` to the org glossary for owners/admins.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  GLOSSARY_TERMS_MAX,
  TRANSCRIPT_REPLACE_MAX,
  cleanTemplateText,
  glossaryTermProblem,
  type TranscriptSegment,
  type TranscriptWordLookalike,
  type TranscriptWordLookalikesAnswer,
  type TranscriptWordLookalikesStatus,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  WORD_FIX_FILTER_THRESHOLD,
  applyWordFixBulkSelection,
  filterWordFixMatches,
  splitWordFixPreview,
  summarizeWordFixSelection,
} from '../lib/meeting-cleanup-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { driftedSegmentIds, tickedAtSameVersion } from '../lib/word-fix.ts';

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(whole % 60)}` : `${m}:${two(whole % 60)}`;
}

function invalidateAfterWordFix(meetingId: string): void {
  // Narrow to transcript.get: redactCandidates is a sensitive audit-logged scan and refetches when the redaction dialog opens (#7525).
  // Every key is scoped to this meeting so other cached meetings are not refetched (#10050).
  const input = { meetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key({ input }) });
}

const KNOWN_LOOKALIKE_CODES = new Set([
  'WORD_LOOKALIKES_BUSY',
  'WORD_LOOKALIKES_TIMEOUT',
  'WORD_LOOKALIKES_FAILED',
  'WORD_LOOKALIKES_TOO_LONG',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
]);

function lookalikeErrorKey(code: string | null): 'WORD_LOOKALIKES_BUSY' | 'WORD_LOOKALIKES_TIMEOUT' | 'WORD_LOOKALIKES_FAILED' | 'WORD_LOOKALIKES_TOO_LONG' | 'AI_BUDGET_EXHAUSTED' | 'AI_STOPPED' | 'default' {
  if (code !== null && KNOWN_LOOKALIKE_CODES.has(code)) {
    return code as 'WORD_LOOKALIKES_BUSY' | 'WORD_LOOKALIKES_TIMEOUT' | 'WORD_LOOKALIKES_FAILED' | 'WORD_LOOKALIKES_TOO_LONG' | 'AI_BUDGET_EXHAUSTED' | 'AI_STOPPED';
  }
  return 'default';
}

export function WordFixOffer({
  meetingId,
  from,
  to,
  segments,
  onClose,
}: {
  meetingId: string;
  from: string;
  to: string;
  segments: readonly TranscriptSegment[];
  onClose: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  const offer = useQuery({
    ...orpc.meetings.transcript.wordMatches.queryOptions({ input: { meetingId, from } }),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const lookalikesStatus = useQuery({
    ...orpc.meetings.transcript.wordLookalikesStatus.queryOptions({ input: { meetingId } }),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), staleTime: 60_000, refetchOnWindowFocus: false });
  const canManageGlossary = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const glossaryList = useQuery({
    ...orpc.meetings.glossary.list.queryOptions({ input: {} }),
    enabled: canManageGlossary,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // The lines the recorder unticked in Slice 1; every offered exact line starts ticked.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  // Tracks the last versions seen by the recorder so any line whose text/version changed on refetch is unticked for review.
  const seenVersions = useRef<Map<string, string>>(new Map());
  // One key for this Slice 1 offer: a repeat of the click writes once.
  const key = useRef(crypto.randomUUID());
  const [fixed, setFixed] = useState<number | null>(null);
  const [slice1Closed, setSlice1Closed] = useState(false);
  const [dismissedTokens, setDismissedTokens] = useState<ReadonlySet<string>>(new Set());
  const [glossaryAdded, setGlossaryAdded] = useState(false);
  const [refreshEpoch, setRefreshEpoch] = useState(0);
  // Synchronous in-flight locks: `isPending` only flips after React re-renders, so a rapid second click would still dispatch (#10050).
  const applyLock = useRef(false);
  const askLock = useRef(false);
  const addLock = useRef(false);
  // Identity of the current offer; a late mutation callback from a previous offer or an unmounted component is ignored.
  const mountedRef = useRef(true);
  const offerId = `${meetingId}\u0000${from}\u0000${to}`;
  const offerIdRef = useRef(offerId);
  offerIdRef.current = offerId;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    // The offer changed without a remount: drop its transient state.
    setUnticked(new Set());
    seenVersions.current = new Map();
    key.current = crypto.randomUUID();
    setFixed(null);
    setSlice1Closed(false);
    setDismissedTokens(new Set());
    setGlossaryAdded(false);
    setRefreshEpoch(0);
    applyLock.current = false;
    askLock.current = false;
    addLock.current = false;
  }, [offerId]);

  const matches = offer.data?.matches ?? [];
  useEffect(() => {
    if (matches.length === 0) return;
    if (seenVersions.current.size === 0) {
      seenVersions.current = new Map(matches.map((m) => [m.segmentId, m.version]));
      return;
    }
    const changed = driftedSegmentIds(seenVersions.current, matches);
    seenVersions.current = new Map(matches.map((m) => [m.segmentId, m.version]));
    if (changed.length > 0) {
      setUnticked((prev) => {
        const copy = new Set(prev);
        for (const id of changed) copy.add(id);
        return copy;
      });
    }
  }, [matches]);

  const chosen = matches.filter((m) => !unticked.has(m.segmentId));
  const apply = useMutation({
    mutationFn: async () => {
      const startedFor = offerIdRef.current;
      const wasCapped = offer.data?.capped === true;
      const result = await orpc.meetings.transcript.replaceWord.call({
        meetingId,
        from,
        to,
        segments: chosen.map((m) => ({ segmentId: m.segmentId, version: seenVersions.current.get(m.segmentId) ?? m.version })),
        idempotencyKey: key.current,
      });
      return { segments: result.segments, wasCapped, startedFor };
    },
    onSuccess: ({ segments: fixedCount, wasCapped, startedFor }) => {
      applyLock.current = false;
      // The write landed, so the data is stale whichever offer is on screen now.
      invalidateAfterWordFix(meetingId);
      if (!mountedRef.current || startedFor !== offerIdRef.current) return;
      setFixed((prev) => (prev ?? 0) + fixedCount);
      setRefreshEpoch((e) => e + 1);
      if (wasCapped) {
        key.current = crypto.randomUUID();
        seenVersions.current = new Map();
        setUnticked(new Set());
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.wordMatches.key({ input: { meetingId } }) });
      } else {
        setSlice1Closed(true);
      }
    },
    onError: () => {
      applyLock.current = false;
      if (!mountedRef.current) return;
      key.current = crypto.randomUUID();
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input: { meetingId } }) });
      void offer.refetch();
    },
  });

  const lookalikes = useMutation({
    mutationFn: () => orpc.meetings.transcript.wordLookalikes.call({ meetingId, from, to }),
    onSettled: () => {
      askLock.current = false;
    },
  });

  const cleanTo = cleanTemplateText(to).normalize('NFC');
  const terms = glossaryList.data?.terms ?? [];
  const alreadyInGlossary = terms.some((item) => item.term.toLocaleLowerCase() === cleanTo.toLocaleLowerCase());
  const canOfferGlossary =
    canManageGlossary &&
    glossaryList.isSuccess &&
    terms.length < GLOSSARY_TERMS_MAX &&
    glossaryTermProblem(cleanTo) === null &&
    !alreadyInGlossary;
  const glossaryAdd = useMutation({
    mutationFn: () => orpc.meetings.glossary.add.call({ term: cleanTo }),
    onSuccess: () => {
      addLock.current = false;
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.glossary.key() });
      if (mountedRef.current) setGlossaryAdded(true);
    },
    onError: () => {
      addLock.current = false;
    },
  });

  const showSlice1Done = fixed !== null;
  const showSlice1List = !slice1Closed && !offer.isPending && !offer.isFetching && !offer.isError && matches.length > 0;
  const vyStatus = lookalikesStatus.data;
  const showVyOffer =
    vyStatus !== undefined &&
    (vyStatus.available ||
      vyStatus.reason === 'transcribing' ||
      vyStatus.reason === 'paused' ||
      vyStatus.reason === 'budget' ||
      vyStatus.reason === 'forbidden');
  const showGlossaryOffer = glossaryAdded || canOfferGlossary;

  if (!showSlice1Done && !showSlice1List && !showVyOffer && !showGlossaryOffer) return null;

  const vyAnswer = lookalikes.data;
  const visibleSuggestions = (vyAnswer?.suggestions ?? []).filter((s) => !dismissedTokens.has(s.token));
  const vyError = lookalikes.error
    ? errorMessage(lookalikes.error)
    : vyAnswer?.state === 'failed'
      ? t(`codes.${lookalikeErrorKey(vyAnswer.errorCode)}`)
      : null;

  return (
    <div className="space-y-2">
      {showSlice1Done && (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm" role="status" data-testid="word-fix-done">
          <span>{fixed === 1 ? t('doneOne') : t('done', { count: String(fixed) })}</span>
          <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onClose}>
            {t('skip')}
          </Button>
        </div>
      )}

      {showSlice1List && (
        <WordFixList
          from={from}
          to={to}
          segments={segments}
          matches={matches}
          capped={offer.data?.capped === true}
          unticked={unticked}
          busy={apply.isPending}
          error={apply.error ? errorMessage(apply.error) : null}
          onToggle={(segmentId, ticked) =>
            setUnticked((prev) => {
              const copy = new Set(prev);
              if (ticked) copy.delete(segmentId);
              else copy.add(segmentId);
              return copy;
            })
          }
          onToggleMany={(segmentIds, ticked) =>
            setUnticked((prev) => applyWordFixBulkSelection(prev, segmentIds, ticked))
          }
          onApply={() => {
            if (applyLock.current || apply.isPending) return;
            applyLock.current = true;
            apply.mutate();
          }}
          onSkip={onClose}
        />
      )}

      {showVyOffer && vyStatus && (
        <WordFixVySection
          status={vyStatus}
          busy={lookalikes.isPending}
          error={vyError}
          answer={vyAnswer ?? null}
          hasVisibleSuggestions={visibleSuggestions.length > 0}
          onAsk={() => {
            if (askLock.current || lookalikes.isPending) return;
            askLock.current = true;
            lookalikes.mutate();
          }}
          onDismiss={onClose}
        />
      )}

      {visibleSuggestions.map((suggestion, index) => (
        <WordLookalikeCard
          key={suggestion.token}
          index={index}
          meetingId={meetingId}
          suggestion={suggestion}
          to={to}
          segments={segments}
          refreshEpoch={refreshEpoch}
          onReplaced={() => setRefreshEpoch((e) => e + 1)}
          onDismiss={() =>
            setDismissedTokens((prev) => {
              const copy = new Set(prev);
              copy.add(suggestion.token);
              return copy;
            })
          }
        />
      ))}

      {showGlossaryOffer && (
        <WordFixGlossarySection
          word={cleanTo}
          added={glossaryAdded}
          busy={glossaryAdd.isPending}
          error={glossaryAdd.error ? errorMessage(glossaryAdd.error) : null}
          onAdd={() => {
            if (addLock.current || glossaryAdd.isPending) return;
            addLock.current = true;
            glossaryAdd.mutate();
          }}
        />
      )}
    </div>
  );
}

/** Pre-click metered Vy trigger + budget estimate + blocked reason + empty-suggestion state (#6190, slice 2). */
export function WordFixVySection({
  status,
  busy,
  error,
  answer,
  hasVisibleSuggestions,
  onAsk,
  onDismiss,
}: {
  status: TranscriptWordLookalikesStatus;
  busy: boolean;
  error: string | null;
  answer: TranscriptWordLookalikesAnswer | null;
  hasVisibleSuggestions: boolean;
  onAsk: () => void;
  onDismiss?: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  const f = useFormat();
  const totalTokens = status.estimate ? status.estimate.inputTokens + status.estimate.outputTokens : null;

  if (!status.available) {
    if (status.reason !== 'transcribing' && status.reason !== 'paused' && status.reason !== 'budget' && status.reason !== 'forbidden') return null;
    const key =
      status.reason === 'transcribing'
        ? 'vyTranscribing'
        : status.reason === 'paused'
          ? 'vyPaused'
          : status.reason === 'budget'
            ? 'vyBudget'
            : 'vyForbidden';
    return (
      <p className="rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground" data-testid="word-fix-vy-blocked">
        {t(key)}
      </p>
    );
  }

  return (
    <div className="space-y-2 rounded-md border border-border bg-card p-3 text-sm" data-testid="word-fix-vy">
      {(!answer || answer.state === 'failed') && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={busy} disabled={busy} onClick={onAsk} data-testid="word-fix-ask-vy">
            {busy ? t('askingVy') : t('askVy')}
          </Button>
          {status.estimate && totalTokens !== null && (
            <span className="text-xs text-muted-foreground" data-testid="word-fix-vy-estimate">
              {status.estimate.cost !== null
                ? t('estimateCost', { tokens: f.number(totalTokens), cost: f.aiAmount(status.estimate.cost) })
                : t('estimateTokens', { tokens: f.number(totalTokens) })}
            </span>
          )}
          {onDismiss && (
            <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={busy} onClick={onDismiss}>
              {t('skip')}
            </Button>
          )}
        </div>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      {answer && answer.state !== 'failed' && !hasVisibleSuggestions && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="word-fix-vy-none">
          {t('lookalikesNone')}
        </p>
      )}
    </div>
  );
}

/** One Vy-suggested look-alike token card: all matches start unticked and bind each tick to the exact line version the recorder viewed. */
function WordLookalikeCard({
  index,
  meetingId,
  suggestion,
  to,
  segments,
  refreshEpoch,
  onReplaced,
  onDismiss,
}: {
  index: number;
  meetingId: string;
  suggestion: TranscriptWordLookalike;
  to: string;
  segments: readonly TranscriptSegment[];
  refreshEpoch: number;
  onReplaced: () => void;
  onDismiss: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  const [matchesData, setMatchesData] = useState<{ matches: TranscriptWordLookalike['matches']; capped: boolean }>(() => ({
    matches: suggestion.matches,
    capped: suggestion.capped,
  }));
  // Store segmentId -> version captured when the recorder ticked the checkbox, so silent version drift unticks the line until reviewed.
  const [ticked, setTicked] = useState<ReadonlyMap<string, string>>(() => new Map());
  const key = useRef(crypto.randomUUID());
  const [fixed, setFixed] = useState<number | null>(null);
  const [closed, setClosed] = useState(false);
  const [refetching, setRefetching] = useState(false);
  const applyLock = useRef(false);
  const mountedRef = useRef(true);
  // Monotonic request sequence: only the newest refresh may write state (#10050).
  const refreshSeq = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** One guarded refresh of this token's matches; a stale or post-unmount response is dropped. */
  const refreshMatches = useRef((): void => undefined);
  refreshMatches.current = () => {
    const seq = ++refreshSeq.current;
    void orpc.meetings.transcript.wordMatches
      .call({ meetingId, from: suggestion.token })
      .then((res) => {
        if (!mountedRef.current || seq !== refreshSeq.current) return;
        setMatchesData({ matches: res.matches, capped: res.capped });
        setTicked((prev) => tickedAtSameVersion(prev, res.matches));
      })
      .catch(() => undefined)
      .finally(() => {
        if (mountedRef.current && seq === refreshSeq.current) setRefetching(false);
      });
  };

  useEffect(() => {
    if (refreshEpoch === 0 || closed) return;
    setRefetching(true);
    refreshMatches.current();
    return () => {
      // Invalidate an in-flight response when the inputs change or the card closes.
      refreshSeq.current++;
    };
  }, [refreshEpoch, closed, meetingId, suggestion.token]);

  const matches = matchesData.matches;
  const versionById = new Map(matches.map((m) => [m.segmentId, m.version]));
  const unticked = new Set(matches.filter((m) => ticked.get(m.segmentId) !== m.version).map((m) => m.segmentId));
  const chosenSegments = Array.from(ticked.entries()).flatMap(([segmentId, version]) =>
    versionById.get(segmentId) === version ? [{ segmentId, version }] : [],
  );
  const apply = useMutation({
    mutationFn: async () => {
      const wasCapped = matchesData.capped;
      const result = await orpc.meetings.transcript.replaceWord.call({
        meetingId,
        from: suggestion.token,
        to,
        segments: chosenSegments,
        idempotencyKey: key.current,
      });
      return { segments: result.segments, wasCapped };
    },
    onSuccess: ({ segments: fixedCount, wasCapped }) => {
      applyLock.current = false;
      invalidateAfterWordFix(meetingId);
      if (!mountedRef.current) return;
      setFixed((prev) => (prev ?? 0) + fixedCount);
      if (wasCapped) {
        key.current = crypto.randomUUID();
        setTicked(new Map());
        setRefetching(true);
      } else {
        setClosed(true);
      }
      onReplaced();
    },
    onError: () => {
      applyLock.current = false;
      if (!mountedRef.current) return;
      key.current = crypto.randomUUID();
      setTicked(new Map());
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input: { meetingId } }) });
      // Same guarded path as the epoch refresh, so an older response cannot clobber a newer one.
      setRefetching(true);
      refreshMatches.current();
    },
  });

  const showDone = fixed !== null;
  const showList = !closed && !refetching && matches.length > 0;
  if (!showDone && !showList) return null;

  return (
    <div className="space-y-2">
      {showDone && (
        <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm" role="status" data-testid="word-fix-lookalike-done">
          <span>{fixed === 1 ? t('doneOne') : t('done', { count: String(fixed) })}</span>
          <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onDismiss}>
            {t('dismissToken')}
          </Button>
        </div>
      )}
      {showList && (
        <WordFixList
          titleId={`word-fix-lookalike-title-${index}`}
          testId="word-fix-lookalike"
          lineTestId="word-fix-lookalike-line"
          titleText={
            matches.length === 1
              ? t('lookalikesTitleOne', { token: suggestion.token, to })
              : t('lookalikesTitle', { token: suggestion.token, to, count: String(matches.length) })
          }
          hintText={t('lookalikesHint')}
          from={suggestion.token}
          to={to}
          segments={segments}
          matches={matches}
          capped={matchesData.capped}
          unticked={unticked}
          busy={apply.isPending}
          error={apply.error ? errorMessage(apply.error) : null}
          onToggle={(segmentId, next) =>
            setTicked((prev) => {
              const copy = new Map(prev);
              const version = versionById.get(segmentId);
              if (next && version !== undefined) copy.set(segmentId, version);
              else copy.delete(segmentId);
              return copy;
            })
          }
          onToggleMany={(segmentIds, next) =>
            setTicked((prev) => {
              const copy = new Map(prev);
              for (const segmentId of segmentIds) {
                const version = versionById.get(segmentId);
                if (next && version !== undefined) copy.set(segmentId, version);
                else copy.delete(segmentId);
              }
              return copy;
            })
          }
          onApply={() => {
            if (applyLock.current || apply.isPending) return;
            applyLock.current = true;
            apply.mutate();
          }}
          onSkip={onDismiss}
          skipLabel={t('dismissToken')}
        />
      )}
    </div>
  );
}

/** Owner/admin one-click offer to add the corrected word into the organization glossary (#6190, slice 2). */
export function WordFixGlossarySection({
  word,
  added,
  busy,
  error,
  onAdd,
}: {
  word: string;
  added: boolean;
  busy: boolean;
  error: string | null;
  onAdd: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  if (added) {
    return (
      <div className="rounded-md bg-muted/50 px-3 py-2 text-sm" role="status" data-testid="word-fix-glossary-done">
        {t('addedGlossary', { word })}
      </div>
    );
  }
  return (
    <div className="space-y-1 rounded-md border border-border bg-card p-3 text-sm" data-testid="word-fix-glossary">
      <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={busy} disabled={busy} onClick={onAdd} data-testid="word-fix-glossary-add">
        {t('addGlossary', { word })}
      </Button>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

/** The offer as the recorder sees it: the question, bulk select/filter workbench, every offered line with inline `from -> to` preview and checkbox, and scoped Ctrl/Cmd+Enter apply. */
export function WordFixList({
  titleId = 'word-fix-title',
  testId = 'word-fix',
  lineTestId = 'word-fix-line',
  titleText,
  hintText,
  skipLabel,
  from,
  to,
  segments,
  matches,
  capped,
  unticked,
  busy,
  error,
  onToggle,
  onToggleMany,
  onApply,
  onSkip,
}: {
  titleId?: string;
  testId?: string;
  lineTestId?: string;
  titleText?: string;
  hintText?: string;
  skipLabel?: string;
  from: string;
  to: string;
  segments: readonly TranscriptSegment[];
  matches: readonly { segmentId: string; occurrences: number }[];
  capped: boolean;
  unticked: ReadonlySet<string>;
  busy: boolean;
  error: string | null;
  onToggle: (segmentId: string, ticked: boolean) => void;
  onToggleMany?: (segmentIds: readonly string[], ticked: boolean) => void;
  onApply: () => void;
  onSkip: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  // The line's checkbox is named by its time and its text (not the time alone: two lines can start in the same second, and a screen reader must tell them apart).
  const rowId = useId();
  const filterInputId = useId();
  const [trackedPair, setTrackedPair] = useState(`${from}\0${to}`);
  const [filterQuery, setFilterQuery] = useState('');
  const composingRef = useRef(false);

  const pairKey = `${from}\0${to}`;
  if (pairKey !== trackedPair) {
    setTrackedPair(pairKey);
    setFilterQuery('');
  }

  const showFilter = matches.length > WORD_FIX_FILTER_THRESHOLD;
  const effectiveQuery = showFilter ? filterQuery : '';

  const byId = useMemo(() => new Map(segments.map((s) => [s.id, s])), [segments]);
  const previewBySegmentId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof splitWordFixPreview>>();
    for (const m of matches) {
      const lineText = byId.get(m.segmentId)?.text ?? '';
      map.set(m.segmentId, splitWordFixPreview(lineText, from));
    }
    return map;
  }, [matches, byId, from]);
  const visibleMatches = useMemo(
    () => filterWordFixMatches(matches, byId, effectiveQuery),
    [matches, byId, effectiveQuery],
  );
  const stats = useMemo(
    () => summarizeWordFixSelection(matches, visibleMatches, unticked),
    [matches, visibleMatches, unticked],
  );

  const handleBulkToggle = (ticked: boolean) => {
    const visibleIds = visibleMatches.map((m) => m.segmentId);
    if (visibleIds.length === 0) return;
    if (onToggleMany) {
      onToggleMany(visibleIds, ticked);
      return;
    }
    for (const id of visibleIds) {
      const isCurrentlyTicked = !unticked.has(id);
      if (isCurrentlyTicked !== ticked) {
        onToggle(id, ticked);
      }
    }
  };

  const heading = titleText ?? (matches.length === 1 ? t('titleOne', { from, to }) : t('title', { from, to, count: String(matches.length) }));

  return (
    <section
      className="space-y-2 rounded-md border border-border bg-card p-3 text-sm"
      aria-labelledby={titleId}
      data-testid={testId}
      onKeyDown={(e) => {
        const targetTag = (e.target as { tagName?: string } | null)?.tagName;
        if (
          targetTag !== 'BUTTON' &&
          !e.repeat &&
          !isImeComposing(e) &&
          !composingRef.current &&
          (e.metaKey || e.ctrlKey) &&
          e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 &&
          !e.altKey &&
          !e.shiftKey
        ) {
          if (!busy && stats.selectedLines > 0) {
            e.preventDefault();
            onApply();
          }
        }
      }}
    >
      <h3 id={titleId} className="font-medium">
        {heading}
      </h3>
      <p className="text-xs text-muted-foreground">{hintText ?? t('hint')}</p>

      <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-1.5">
        <span className="text-xs text-muted-foreground tabular-nums" data-testid={`${testId}-summary`}>
          {t('selectionSummary', {
            selectedLines: String(stats.selectedLines),
            totalLines: String(stats.totalLines),
            selectedMatches: String(stats.selectedOccurrences),
            totalMatches: String(stats.totalOccurrences),
          })}
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            disabled={busy || stats.visibleLines === 0 || stats.visibleSelectedLines === stats.visibleLines}
            onClick={() => handleBulkToggle(true)}
            data-testid={`${testId}-select-all`}
          >
            {t('selectAll')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            disabled={busy || stats.visibleSelectedLines === 0}
            onClick={() => handleBulkToggle(false)}
            data-testid={`${testId}-clear-all`}
          >
            {t('clearAll')}
          </Button>
        </div>
      </div>

      {showFilter && (
        <div className="flex flex-wrap items-center gap-1.5">
          <label htmlFor={filterInputId} className="sr-only">
            {t('filterLabel')}
          </label>
          <Input
            id={filterInputId}
            type="search"
            placeholder={t('filterPlaceholder')}
            value={filterQuery}
            maxLength={200}
            onChange={(e) => setFilterQuery(e.target.value)}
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
              const isComposing = composingRef.current || isImeComposing(e);
              if (e.key === 'Escape' && !isComposing && filterQuery !== '') {
                e.preventDefault();
                e.stopPropagation();
                setFilterQuery('');
              }
            }}
            className="h-8 w-full max-w-sm max-md:min-h-11"
            data-testid={`${testId}-filter`}
          />
          {filterQuery !== '' && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setFilterQuery('')}
              data-testid={`${testId}-filter-clear`}
            >
              {t('filterClear')}
            </Button>
          )}
        </div>
      )}

      {showFilter && visibleMatches.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2 py-2 text-xs text-muted-foreground" data-testid={`${testId}-filter-empty`}>
          <span>{t('filterEmpty')}</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => setFilterQuery('')}
            data-testid={`${testId}-filter-reset`}
          >
            {t('filterReset')}
          </Button>
        </div>
      ) : (
        <ul className="space-y-1">
          {visibleMatches.map((m) => {
            const line = byId.get(m.segmentId);
            const lineText = line?.text ?? '';
            const time = clock(line?.startSeconds ?? 0);
            const previewParts = previewBySegmentId.get(m.segmentId) ?? splitWordFixPreview(lineText, from);
            return (
              <li key={m.segmentId} data-testid={lineTestId}>
                <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border p-2">
                  <Checkbox
                    checked={!unticked.has(m.segmentId)}
                    disabled={busy}
                    onCheckedChange={(next) => onToggle(m.segmentId, next === true)}
                    aria-labelledby={`${rowId}-${m.segmentId}-time ${rowId}-${m.segmentId}-text`}
                    className="mt-1 max-md:size-5"
                  />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span id={`${rowId}-${m.segmentId}-time`} className="block text-xs text-muted-foreground">
                      {t('line', { time })} · {m.occurrences === 1 ? t('occurrencesOne') : t('occurrences', { count: String(m.occurrences) })}
                    </span>
                    <span id={`${rowId}-${m.segmentId}-text`} className="sr-only">
                      {lineText}
                    </span>
                    <span aria-hidden="true" className="block whitespace-pre-wrap break-words" data-testid={`${lineTestId}-preview`}>
                      {previewParts.map((part, partIdx) =>
                        part.kind === 'match' ? (
                          <span key={partIdx} className="inline-flex flex-wrap items-baseline gap-0.5 align-baseline" data-testid="word-fix-match-preview">
                            <mark className="rounded bg-warning/20 px-0.5 text-foreground line-through decoration-destructive/70">{part.text}</mark>
                            <span className="text-xs text-muted-foreground">{' -> '}</span>
                            <strong className="rounded bg-primary/10 px-0.5 font-medium text-foreground">{to}</strong>
                          </span>
                        ) : (
                          part.text
                        ),
                      )}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
      {capped && <p className="text-xs text-muted-foreground">{t('capped', { max: String(TRANSCRIPT_REPLACE_MAX) })}</p>}
      {error && <ErrorText>{error}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" className={PHONE_TARGET} loading={busy} disabled={busy || stats.selectedLines === 0} onClick={onApply}>
          {stats.selectedLines === 1 ? t('applyOne') : t('apply', { count: String(stats.selectedLines) })}
        </Button>
        <Button size="sm" variant="ghost" className={PHONE_TARGET} disabled={busy} onClick={onSkip}>
          {skipLabel ?? t('skip')}
        </Button>
        <span className="text-xs text-muted-foreground" data-testid={`${testId}-shortcut-hint`}>
          {t('shortcutHint')}
        </span>
      </div>
    </section>
  );
}

