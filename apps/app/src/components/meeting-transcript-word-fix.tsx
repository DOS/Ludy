// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" (#6190, slice 1): after the recorder fixes one word on a draft line, the other draft lines that hold the same word (whole word, exactly as typed, found by the server) are offered with a checkbox each, and the
// recorder's button fixes the ticked ones. Nothing is changed before the click, no model is asked, and the screen shows the lines as they are now, never anything the server did not send as an id and a count.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { TRANSCRIPT_REPLACE_MAX, type TranscriptSegment } from '@ludy/kernel-contract';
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

export function WordFixOffer({ meetingId, from, to, segments, onClose }: { meetingId: string; from: string; to: string; segments: readonly TranscriptSegment[]; onClose: () => void }) {
  const t = useTranslations('meetings.transcript.wordFix');
  const offer = useQuery({ ...orpc.meetings.transcript.wordMatches.queryOptions({ input: { meetingId, from } }), staleTime: 0, refetchOnWindowFocus: false });
  // The lines the recorder unticked; every offered line starts ticked.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  // One key for this offer: a repeat of the click (the answer was lost) writes once.
  const key = useRef(crypto.randomUUID());
  const [fixed, setFixed] = useState<number | null>(null);
  const matches = offer.data?.matches ?? [];
  const chosen = matches.filter((m) => !unticked.has(m.segmentId));
  const apply = useMutation({
    mutationFn: () => orpc.meetings.transcript.replaceWord.call({ meetingId, from, to, segments: chosen.map((m) => ({ segmentId: m.segmentId, version: m.version })), idempotencyKey: key.current }),
    onSuccess: (result) => {
      setFixed(result.segments);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key() });
    },
    // A line that changed meanwhile: look at the offer again, with a new key for the new call.
    onError: () => {
      key.current = crypto.randomUUID();
      void offer.refetch();
    },
  });

  if (fixed !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/50 px-3 py-2 text-sm" role="status" data-testid="word-fix-done">
        <span>{fixed === 1 ? t('doneOne') : t('done', { count: String(fixed) })}</span>
        <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={onClose}>
          {t('skip')}
        </Button>
      </div>
    );
  }
  // Nothing else holds the word (or the question has not been answered): no offer, no noise.
  if (offer.isPending || offer.isError || matches.length === 0) return null;
  return (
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
  );
}

/** The offer as the recorder sees it: the question, every offered line with its checkbox (ticked unless in `unticked`), and the two buttons. */
export function WordFixList({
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
  return (
    <section className="space-y-2 rounded-md border border-border bg-card p-3 text-sm" aria-labelledby="word-fix-title" data-testid="word-fix">
      <h3 id="word-fix-title" className="font-medium">
        {matches.length === 1 ? t('titleOne', { from, to }) : t('title', { from, to, count: String(matches.length) })}
      </h3>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      <ul className="space-y-1">
        {matches.map((m) => {
          const line = byId.get(m.segmentId);
          const time = clock(line?.startSeconds ?? 0);
          return (
            <li key={m.segmentId} data-testid="word-fix-line">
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
          {t('skip')}
        </Button>
      </div>
    </section>
  );
}
