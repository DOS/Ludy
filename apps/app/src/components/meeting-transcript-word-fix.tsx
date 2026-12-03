// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slices 1 and 2): after the recorder fixes one word on a draft line, Slice 1 offers the other draft lines holding that exact word (ticked by default),
// and Slice 2 offers one metered click for the recorder's own Vy to suggest up to 5 look-alike mishearing tokens (listed unticked, applying with the recorder's own `to`) plus adding `to` to the org glossary for owners/admins.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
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
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(whole % 60)}` : `${m}:${two(whole % 60)}`;
}

function invalidateAfterWordFix(): void {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key() });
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
  // One key for this Slice 1 offer: a repeat of the click writes once.
  const key = useRef(crypto.randomUUID());
  const [fixed, setFixed] = useState<number | null>(null);
  const [dismissedTokens, setDismissedTokens] = useState<ReadonlySet<string>>(new Set());
  const [glossaryAdded, setGlossaryAdded] = useState(false);

  const matches = offer.data?.matches ?? [];
  const chosen = matches.filter((m) => !unticked.has(m.segmentId));
  const apply = useMutation({
    mutationFn: () =>
      orpc.meetings.transcript.replaceWord.call({
        meetingId,
        from,
        to,
        segments: chosen.map((m) => ({ segmentId: m.segmentId, version: m.version })),
        idempotencyKey: key.current,
      }),
    onSuccess: (result) => {
      setFixed(result.segments);
      invalidateAfterWordFix();
    },
    onError: () => {
      key.current = crypto.randomUUID();
      void offer.refetch();
    },
  });

  const lookalikes = useMutation({
    mutationFn: () => orpc.meetings.transcript.wordLookalikes.call({ meetingId, from, to }),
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
      setGlossaryAdded(true);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.glossary.key() });
    },
  });

  const showSlice1Done = fixed !== null;
  const showSlice1List = fixed === null && !offer.isPending && !offer.isError && matches.length > 0;
  const vyStatus = lookalikesStatus.data;
  const showVyOffer =
    vyStatus !== undefined &&
    (vyStatus.available || vyStatus.reason === 'paused' || vyStatus.reason === 'budget' || vyStatus.reason === 'forbidden');
  const showGlossaryOffer = glossaryAdded || canOfferGlossary;

  if (!showSlice1Done && !showSlice1List && !showVyOffer && !showGlossaryOffer) return null;

  const vyAnswer = lookalikes.data;
  const visibleSuggestions = (vyAnswer?.suggestions ?? []).filter((s) => !dismissedTokens.has(s.token));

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
          onApply={() => apply.mutate()}
          onSkip={onClose}
        />
      )}

      {showVyOffer && vyStatus && (
        <WordFixVySection
          status={vyStatus}
          busy={lookalikes.isPending}
          error={lookalikes.error ? errorMessage(lookalikes.error) : vyAnswer?.state === 'failed' && vyAnswer.errorCode ? errorMessage({ code: vyAnswer.errorCode }) : null}
          answer={vyAnswer ?? null}
          hasVisibleSuggestions={visibleSuggestions.length > 0}
          onAsk={() => lookalikes.mutate()}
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
          onAdd={() => glossaryAdd.mutate()}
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
  const totalTokens = status.estimate ? status.estimate.inputTokens + status.estimate.outputTokens : null;

  if (!status.available) {
    if (status.reason !== 'paused' && status.reason !== 'budget' && status.reason !== 'forbidden') return null;
    const key = status.reason === 'paused' ? 'vyPaused' : status.reason === 'budget' ? 'vyBudget' : 'vyForbidden';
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
                ? t('estimateCost', { tokens: String(totalTokens), cost: status.estimate.cost })
                : t('estimateTokens', { tokens: String(totalTokens) })}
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

/** One Vy-suggested look-alike token card: all matches start unticked so the recorder chooses which lines to rewrite with `to`. */
function WordLookalikeCard({
  index,
  meetingId,
  suggestion,
  to,
  segments,
  onDismiss,
}: {
  index: number;
  meetingId: string;
  suggestion: TranscriptWordLookalike;
  to: string;
  segments: readonly TranscriptSegment[];
  onDismiss: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  const liveMatches = useQuery({
    ...orpc.meetings.transcript.wordMatches.queryOptions({ input: { meetingId, from: suggestion.token } }),
    initialData: { matches: suggestion.matches, capped: suggestion.capped },
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  // Store explicitly ticked IDs so every line starts unticked even if versions refetch after another replacement.
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const key = useRef(crypto.randomUUID());
  const [fixed, setFixed] = useState<number | null>(null);

  const matches = liveMatches.data.matches;
  const unticked = new Set(matches.filter((m) => !ticked.has(m.segmentId)).map((m) => m.segmentId));
  const chosen = matches.filter((m) => ticked.has(m.segmentId));
  const apply = useMutation({
    mutationFn: () =>
      orpc.meetings.transcript.replaceWord.call({
        meetingId,
        from: suggestion.token,
        to,
        segments: chosen.map((m) => ({ segmentId: m.segmentId, version: m.version })),
        idempotencyKey: key.current,
      }),
    onSuccess: (result) => {
      setFixed(result.segments);
      invalidateAfterWordFix();
    },
    onError: () => {
      key.current = crypto.randomUUID();
      void liveMatches.refetch();
    },
  });

  if (fixed !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm" role="status" data-testid="word-fix-lookalike-done">
        <span>{fixed === 1 ? t('doneOne') : t('done', { count: String(fixed) })}</span>
        <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onDismiss}>
          {t('dismissToken')}
        </Button>
      </div>
    );
  }
  if (matches.length === 0) return null;

  return (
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
      capped={liveMatches.data.capped}
      unticked={unticked}
      busy={apply.isPending}
      error={apply.error ? errorMessage(apply.error) : null}
      onToggle={(segmentId, next) =>
        setTicked((prev) => {
          const copy = new Set(prev);
          if (next) copy.add(segmentId);
          else copy.delete(segmentId);
          return copy;
        })
      }
      onApply={() => apply.mutate()}
      onSkip={onDismiss}
      skipLabel={t('dismissToken')}
    />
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

/** The offer as the recorder sees it: the question, every offered line with its checkbox (ticked unless in `unticked`), and the two buttons. */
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
  onApply: () => void;
  onSkip: () => void;
}) {
  const t = useTranslations('meetings.transcript.wordFix');
  const byId = new Map(segments.map((s) => [s.id, s]));
  const chosen = matches.filter((m) => !unticked.has(m.segmentId)).length;
  const heading = titleText ?? (matches.length === 1 ? t('titleOne', { from, to }) : t('title', { from, to, count: String(matches.length) }));
  return (
    <section className="space-y-2 rounded-md border border-border bg-card p-3 text-sm" aria-labelledby={titleId} data-testid={testId}>
      <h3 id={titleId} className="font-medium">
        {heading}
      </h3>
      <p className="text-xs text-muted-foreground">{hintText ?? t('hint')}</p>
      <ul className="space-y-1">
        {matches.map((m) => {
          const line = byId.get(m.segmentId);
          const time = clock(line?.startSeconds ?? 0);
          return (
            <li key={m.segmentId} data-testid={lineTestId}>
              <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border p-2">
                <Checkbox checked={!unticked.has(m.segmentId)} disabled={busy} onCheckedChange={(next) => onToggle(m.segmentId, next === true)} aria-label={t('line', { time })} className="mt-1 max-md:size-5" />
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block text-xs text-muted-foreground">
                    {t('line', { time })} · {m.occurrences === 1 ? t('occurrencesOne') : t('occurrences', { count: String(m.occurrences) })}
                  </span>
                  <span className="block whitespace-pre-wrap break-words">{line?.text ?? ''}</span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {capped && <p className="text-xs text-muted-foreground">{t('capped', { max: String(TRANSCRIPT_REPLACE_MAX) })}</p>}
      {error && <ErrorText>{error}</ErrorText>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" className="max-md:min-h-11" loading={busy} disabled={chosen === 0} onClick={onApply}>
          {chosen === 1 ? t('applyOne') : t('apply', { count: String(chosen) })}
        </Button>
        <Button size="sm" variant="ghost" className="max-md:min-h-11" disabled={busy} onClick={onSkip}>
          {skipLabel ?? t('skip')}
        </Button>
      </div>
    </section>
  );
}

