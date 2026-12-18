// SPDX-License-Identifier: AGPL-3.0-only
// "Tuần này" (#3949, plan docs/plan/meetings.md §1 "the weekly job"): on the meetings page, what was decided in the meetings the member reads over the last 7, 14 or 30 days and what is still open, meeting by meeting.
// The facts are read by code as the member (a meeting they do not read, a draft result and a meeting past its text date show nothing) and work with AI off. Every fact is numbered and sits under the meeting
// it comes from, with a link. On top, one click has the member's own Vy write two or three sentences from those numbered facts: code checked each sentence before it got here (it must cite facts above and write
// no figure or date they do not hold), the answer lives only in this component's state and is never stored.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DIGEST_DAYS, digestLines, factsKeyOf, vnDateOf, type DigestAnswer, type DigestAsk, type DigestFacts } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { askBlocked } from './meeting-ask.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { FactNumber, OpenItemLine } from './meeting-open-item.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { copyPlainText, formatWeeklyDigestPlainText, isDigestAnswerStale } from '../lib/open-actions-filters.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// Reading the facts is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const EMPTY_MEMBERS: readonly { userId: string; displayName: string | null; email: string }[] = [];
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'DIGEST_TIMEOUT', 'DIGEST_FAILED', 'DIGEST_UNPARSABLE', 'DIGEST_TOO_LONG', 'DIGEST_NOTHING', 'DIGEST_BUSY'] as const;

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function digestFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

export function MeetingDigest({ slug }: { slug: string }) {
  const t = useTranslations('meetings.digest');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [days, setDays] = useState<DigestAsk['days']>(7);
  // The picker changes the facts below it while the focus stays on it: once the new window has loaded, a polite line says which one is shown (WCAG 4.1.3). Empty until the member uses the picker.
  const [picked, setPicked] = useState(false);
  const [vyRecap, setVyRecap] = useState<{ slug: string; days: DigestAsk['days']; answer: DigestAnswer } | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [digestEpoch, setDigestEpoch] = useState(0);
  const digestEpochRef = useRef(0);
  digestEpochRef.current = digestEpoch;

  const clearCopyFeedback = useCallback(() => {
    copyRequestSeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }, []);

  const [trackedSlug, setTrackedSlug] = useState(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setDigestEpoch((e) => e + 1);
    setVyRecap(null);
    setCopied(false);
    setCopyStatus(null);
    setCopyFailed(false);
  }

  useEffect(() => {
    clearCopyFeedback();
  }, [slug, clearCopyFeedback]);

  useEffect(
    () => () => {
      copyRequestSeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    },
    [],
  );

  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const members = orgQuery.data?.members ?? EMPTY_MEMBERS;
  // The card stays on screen while another window loads (the picker the member just used must not vanish).
  const facts = useQuery({ ...orpc.meetings.digest.facts.queryOptions({ input: { days } }), ...READ_ONCE, placeholderData: keepPreviousData });
  const data = facts.data;
  // The numbered facts once per render: the count and the key both read them (#7311).
  const lines = useMemo(() => (data ? digestLines(data) : []), [data]);
  const pageKey = useMemo(
    () => factsKeyOf(lines.map((l) => `${l.date}\u0002${l.meeting}\u0002${l.text}`)),
    [lines],
  );
  const freshVyAnswer = useMemo(() => {
    if (!data || data.empty || facts.isPlaceholderData || facts.error || !vyRecap) return null;
    if (vyRecap.slug !== slug || vyRecap.days !== data.days) return null;
    if (vyRecap.answer.state !== 'written' || vyRecap.answer.sentences.length === 0) return null;
    if (isDigestAnswerStale(vyRecap.answer, lines.length, pageKey)) return null;
    return vyRecap.answer;
  }, [data, facts.isPlaceholderData, facts.error, vyRecap, slug, lines.length, pageKey]);
  const digestText = useMemo(() => {
    if (!data || data.empty || facts.isPlaceholderData || facts.error) return '';
    return formatWeeklyDigestPlainText(data, {
      locale,
      members,
      vyAnswer: freshVyAnswer,
      vyAnswerDays: vyRecap?.days,
    });
  }, [data, facts.isPlaceholderData, facts.error, locale, members, freshVyAnswer, vyRecap?.days]);
  const canCopyDigest = digestText !== '';

  const handleCopyDigest = () => {
    if (!data || !canCopyDigest) return;
    const seq = ++copyRequestSeqRef.current;
    const windowDays = data.days;
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    void copyPlainText(digestText, clipboard).then((ok) => {
      if (copyRequestSeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopied(true);
        setCopyFailed(false);
        setCopyStatus(t('copyDigestStatus', { count: windowDays }));
        copyTimerRef.current = setTimeout(() => {
          if (copyRequestSeqRef.current !== seq) return;
          setCopied(false);
          setCopyStatus(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopied(false);
        setCopyFailed(true);
        setCopyStatus(t('copyDigestFailed'));
      }
    });
  };

  // The first read failed: the error stands alone. A window the member picked failed: the card stays with its picker (they may pick another window) and the error sits in it, so the focus is not lost (WCAG 2.4.3).
  if (facts.error && !data && !picked) return <ErrorText>{errorMessage(facts.error)}</ErrorText>;
  // Nothing else is shown until the facts have been read.
  if (!data && !facts.error) return null;
  const currentDigestEpoch = digestEpoch;
  return (
    <Card data-testid="meeting-digest">
      <CardHeader>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {t('title')}
          </CardTitle>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canCopyDigest}
              onClick={handleCopyDigest}
              className="max-md:min-h-11"
              data-testid="digest-copy"
            >
              {copied ? t('copiedDigest') : t('copyDigest')}
            </Button>
            <span
              role="status"
              aria-live="polite"
              data-testid="digest-copy-status"
              className={copyFailed ? 'text-xs text-destructive' : copyStatus ? 'text-xs text-muted-foreground' : 'sr-only'}
            >
              {copyStatus ?? ''}
            </span>
          </div>
        </div>
        <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{t('description')}</span>
          <NativeSelect aria-label={t('window')} value={String(days)} onChange={(e) => {
              const nextDays = Number(e.target.value) as DigestAsk['days'];
              setPicked(true);
              setDays(nextDays);
              if (nextDays !== days) {
                setDigestEpoch((n) => n + 1);
                setVyRecap(null);
                clearCopyFeedback();
              }
            }}
            data-testid="digest-window"
          >
            {DIGEST_DAYS.map((d) => (
              <NativeSelectOption key={d} value={String(d)}>
                {t('days', { count: String(d) })}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p role="status" className="sr-only" data-testid="digest-window-status">
          {picked && !facts.isPlaceholderData && !facts.error ? t('windowShown', { count: String(days) }) : ''}
        </p>
        {!data ? (
          <ErrorText>{errorMessage(facts.error)}</ErrorText>
        ) : data.empty ? (
          <>
            <p className="text-sm text-muted-foreground" data-testid="digest-nothing">
              {t('nothing', { count: String(days) })}
            </p>
            {data.cut && (
              <p className="text-xs text-muted-foreground" data-testid="digest-cut">
                {t('cut')}
              </p>
            )}
          </>
        ) : (
          <>
            <Meetings slug={slug} facts={data} />
            {data.cut && (
              <p className="text-xs text-muted-foreground" data-testid="digest-cut">
                {t('cut')}
              </p>
            )}
            <VyWords
              key={`${slug}:${days}:${currentDigestEpoch}`}
              days={days}
              count={lines.length}
              pageKey={pageKey}
              onAnswerChange={(answer) => {
                if (digestEpochRef.current !== currentDigestEpoch) return;
                clearCopyFeedback();
                setVyRecap(answer ? { slug, days, answer } : null);
              }}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}

// The numbered facts, meeting by meeting: the number is the one a sentence of Vy cites (decisions, then open items, in the order `digestLines` numbers them).
function Meetings({ slug, facts }: { slug: string; facts: DigestFacts }) {
  const t = useTranslations('meetings.digest');
  let n = 0;
  return (
    <div className="space-y-4 text-sm">
      {facts.meetings.map((meeting) => (
        <section key={meeting.meetingId} className="space-y-1" data-testid="digest-meeting">
          <h3 className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <Link to="/$slug/meetings/$id" params={{ slug, id: meeting.meetingId }} className={`text-link underline ${PHONE_TARGET}`} data-testid="digest-open-meeting">
              {meeting.title}
            </Link>
            <span className="text-xs font-normal text-muted-foreground">{vnDateOf(meeting.startedAt)}</span>
          </h3>
          <ol className="space-y-1">
            {meeting.decisions.map((decision, index) => (
              <li key={`d${index}`} className="flex gap-2" data-testid="digest-fact" data-kind="decision">
                <FactNumber n={(n += 1)} />
                <span>
                  <Badge variant="outline" className="mr-2">
                    {t('decision')}
                  </Badge>
                  {decision}
                </span>
              </li>
            ))}
            {meeting.items.map((item) => (
              <OpenItemLine key={item.id} n={(n += 1)} item={item} testId="digest-fact" kind="item" lead={<Badge variant="outline">{t('open')}</Badge>} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

// The click: Vy's two or three sentences. Absent when AI is off (no model, the deployment's switch, no right to work with Vy), with the reason said when the member could expect it to be there.
function VyWords({
  days,
  count,
  pageKey,
  onAnswerChange,
}: {
  days: DigestAsk['days'];
  count: number;
  pageKey: string;
  onAnswerChange: (answer: DigestAnswer | null) => void;
}) {
  const t = useTranslations('meetings.digest');
  const ask = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.digest.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const recap = useMutation({
    mutationFn: (): Promise<DigestAnswer> => orpc.meetings.digest.recap.call({ days }),
    onMutate: () => {
      if (mountedRef.current) onAnswerChange(null);
    },
    onSuccess: (answer) => {
      if (mountedRef.current) onAnswerChange(answer);
    },
    onError: () => {
      if (mountedRef.current) onAnswerChange(null);
    },
  });
  if (!status.data) return null;
  const blocked = askBlocked(status.data, ai.status);
  // With AI off the facts above are the whole digest: no button and no message about what is not there.
  if (blocked === 'off' || blocked === 'noModel') return null;
  const cost = status.data.estimate?.cost ?? null;
  const tokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="digest-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton size="sm" variant="outline" loading={recap.isPending} disabled={recap.isPending} blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null} blockedReasonId={blockedId} onClick={() => recap.mutate()} data-testid="digest-recap">
          {t('submit')}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="digest-blocked">
            {ask(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
        {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: f.number(tokens) })}</span>}
      </div>
      <div aria-live="polite" className="space-y-2">
        {recap.isPending && <p className="text-xs">{t('running')}</p>}
        {recap.error && <ErrorText>{errorMessage(recap.error)}</ErrorText>}
        {recap.data && <DigestResult answer={recap.data} count={count} pageKey={pageKey} />}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the sentences with the numbers of the facts they rest on, or "nothing to add", or the fixed words of a failure.
export function DigestResult({ answer, count, pageKey }: { answer: DigestAnswer; count?: number; pageKey?: string }) {
  const t = useTranslations('meetings.digest');
  if (answer.state === 'written') {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="digest-answer">
        <p className="text-sm font-semibold">{t('answerTitle')}</p>
        <ol className="space-y-2">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="digest-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <p className="text-xs text-muted-foreground">{t('cites', { numbers: sentence.facts.join(', ') })}</p>
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        {isDigestAnswerStale(answer, count, pageKey) && (
          <p className="text-xs text-destructive" role="status" data-testid="digest-stale">
            {t('stale')}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return answer.state === 'failed' ? (
    <div data-testid="digest-failed">
      <ErrorText>{`${t('failed')} ${t(`codes.${digestFailureKey(answer.errorCode)}`)}`}</ErrorText>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground" data-testid="digest-none">
      {t('none')}
    </p>
  );
}
