// SPDX-License-Identifier: AGPL-3.0-only
// The machine translation of a meeting's transcript on its page (meetings integrations E2, #3185, plan section 7a). Any reader can ask for a translation of the lines they read, and the
// recorder for their own draft: "Dịch sang ..." asks the member's own Vy, in the member's own request, to translate the next batch of chunks of the lines and keep what it finished. While
// this page is open it asks again as each batch ends, until the transcript is translated, a chunk is refused for the budget ("Chờ ngân sách AI"), the member stops it or a request
// fails; with the page closed the next click goes on from the parts already kept. The translation sits under each original line as "Bản dịch máy", never in its place, only the member who
// asked reads it, and it is never the source of a task, mail, post, webhook, search hit or export.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { TranscriptTranslationView, TranslationTarget } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import { ErrorText } from './ui.tsx';
import { TranslationTargetPicker, translateBlocked } from './meeting-translation.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { computeTranscriptProgress } from '../lib/meeting-delivery-workbench.ts';
import { hasChoice, langTag, pickedTarget } from '../lib/translation-targets.ts';

type Part = TranscriptTranslationView['parts'][number];
const EMPTY_PARTS: ReadonlyMap<string, Part> = new Map();
const KNOWN_CODES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'TRANSLATE_TIMEOUT', 'TRANSLATE_FAILED', 'TRANSLATE_UNPARSABLE', 'TRANSLATE_EMPTY', 'TRANSLATE_TOO_LONG', 'TRANSLATION_TOO_LARGE', 'RUN_ENDED', 'RUN_CANCELLED', 'TRANSLATE_RUNNING', 'TRANSLATION_DONE', 'TRANSLATION_STALE'] as const;
type KnownCode = (typeof KNOWN_CODES)[number];
const knownCode = (code: unknown): KnownCode | 'default' => ((KNOWN_CODES as readonly string[]).includes(code as string) ? (code as KnownCode) : 'default');

const KNOWN_MARKS = ['NUMBER_DROPPED', 'NAME_ADDED', 'DATE_CHANGED'] as const;
type KnownMark = (typeof KNOWN_MARKS)[number];
const KNOWN_MARK_SET: ReadonlySet<string> = new Set(KNOWN_MARKS);
const isKnownMark = (code: unknown): code is KnownMark => typeof code === 'string' && KNOWN_MARK_SET.has(code);

function safeLanguageName(names: Readonly<Record<string, string>>, code: string): string {
  if (Object.hasOwn(names, code)) {
    const label = names[code];
    if (typeof label === 'string' && label !== '') return label;
  }
  return code;
}

interface InFlightLock {
  meetingId: string;
  target: TranslationTarget | undefined;
  epoch: number;
}

function isLockActive(
  lock: InFlightLock | null,
  meetingId: string,
  target: TranslationTarget | undefined,
  epoch: number,
): boolean {
  return lock !== null && lock.meetingId === meetingId && lock.target === target && lock.epoch === epoch;
}

// Only what the panel shows for this exact meeting and target language (never unrelated meetings or other languages,
// and never the summary's own reads, which are audited).
const refreshStatus = (meetingId: string, target: TranslationTarget | undefined) => {
  const input = { meetingId, ...(target ? { to: target } : {}) };
  return queryClient.refetchQueries({
    queryKey: orpc.meetings.translation.transcriptStatus.queryKey({ input }),
    type: 'active',
    exact: true,
  });
};

const refresh = (meetingId: string, target: TranslationTarget | undefined) => {
  const input = { meetingId, ...(target ? { to: target } : {}) };
  return Promise.all([
    queryClient.refetchQueries({
      queryKey: orpc.meetings.translation.transcriptStatus.queryKey({ input }),
      type: 'active',
      exact: true,
    }),
    queryClient.refetchQueries({
      queryKey: orpc.meetings.translation.transcriptGet.queryKey({ input }),
      type: 'active',
      exact: true,
    }),
  ]);
};

/** The member's own translated parts of the transcript, by the line they translate; empty until they asked. The read is audited, so it is not refetched on focus. */
export function useTranscriptParts(meetingId: string, target?: TranslationTarget): { parts: ReadonlyMap<string, Part>; to: string } {
  const query = useQuery({
    ...orpc.meetings.translation.transcriptGet.queryOptions({ input: { meetingId, ...(target ? { to: target } : {}) } }),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
  // Only parts of this exact meeting and the language asked for are shown: while another meeting or language loads, lines show none rather than stale parts.
  const data =
    query.data && query.data.meetingId === meetingId && (target === undefined || query.data.to === target)
      ? query.data
      : undefined;
  const parts = useMemo<ReadonlyMap<string, Part>>(() => {
    if (!data || data.parts.length === 0) return EMPTY_PARTS;
    return new Map(data.parts.map((p) => [p.lineId, p]));
  }, [data]);
  return { parts, to: data?.to ?? target ?? 'en' };
}

/** The second line under an original line: the translation with its label and marks, or the fixed word when the line could not be translated. */
export function TranslatedLine({ part, to }: { part: Part; to: string }) {
  const t = useTranslations('meetings.transcript.translation');
  const knownMarks: KnownMark[] = [];
  if (part.state !== 'refused') {
    const seenMarks = new Set<KnownMark>();
    for (const code of part.codes) {
      if (isKnownMark(code) && !seenMarks.has(code)) {
        seenMarks.add(code);
        knownMarks.push(code);
      }
    }
  }
  return (
    <div className="border-l-2 border-muted pl-2 text-sm text-muted-foreground" data-testid="transcript-translation-line">
      <Badge variant="outline" className="mr-1">
        {t('label')}
      </Badge>
      {part.state === 'refused' ? (
        <span className="text-xs">({t('refused')})</span>
      ) : (
        <>
          <span className="whitespace-pre-wrap" lang={langTag(to)} data-testid="transcript-translation-text">
            {part.text}
          </span>
          {knownMarks.map((code) => (
            <Badge key={code} variant="outline" className="ml-1" data-testid="translation-mark">
              {t(`marks.${code}`)}
            </Badge>
          ))}
        </>
      )}
      {part.stale && <span className="ml-1 text-xs text-warning">{t('staleLine')}</span>}
    </div>
  );
}

interface TranscriptRunVars {
  reqMeetingId: string;
  reqTarget: TranslationTarget | undefined;
  reqEpoch: number;
}

// `target` is the language the member picked, kept by the transcript so its lines show the same one; `onTarget` changes it. None until they pick (the server then takes the other language of the pair).
export function TranscriptTranslationPanel({ meetingId, target, onTarget }: { meetingId: string; target?: TranslationTarget | undefined; onTarget?: ((to: TranslationTarget | undefined) => void) | undefined }) {
  const t = useTranslations('meetings.transcript.translation');
  const tt = useTranslations('meetings.translationTargets');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.translation.transcriptStatus.queryOptions({ input: { meetingId, ...(target ? { to: target } : {}) } }), refetchOnWindowFocus: false, placeholderData: keepPreviousData });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const pickerId = useId();
  const countsId = useId();
  const mountedRef = useRef(true);
  const scopeRef = useRef<{ meetingId: string; target: TranslationTarget | undefined }>({ meetingId, target });
  const epochRef = useRef(0);
  const translateInFlightRef = useRef<InFlightLock | null>(null);
  const stopInFlightRef = useRef<InFlightLock | null>(null);
  const [epoch, setEpoch] = useState(0);
  // Scoped auto-batch loop: only active while both meetingId and target match the run the user clicked.
  const [autoRun, setAutoRun] = useState<{ meetingId: string; target: TranslationTarget | undefined; epoch: number } | null>(null);
  const lastRemaining = useRef<number | null>(null);
  const translate = useMutation({
    mutationFn: (vars: TranscriptRunVars) =>
      orpc.meetings.translation.transcriptTranslate.call({ meetingId: vars.reqMeetingId, ...(vars.reqTarget ? { to: vars.reqTarget } : {}) }),
    // The mutation stays pending until the status is read again, so the screen never shows the state before the batch that just ended.
    onSuccess: (result, vars) => {
      if (!mountedRef.current) return;
      if (vars.reqMeetingId !== scopeRef.current.meetingId || vars.reqTarget !== scopeRef.current.target || vars.reqEpoch !== epochRef.current) {
        return;
      }
      if (result.state === 'failed' && result.translated === 0 && result.errorCode !== 'TRANSLATION_STALE') {
        return refreshStatus(vars.reqMeetingId, vars.reqTarget);
      }
      return refresh(vars.reqMeetingId, vars.reqTarget);
    },
    // A refusal ends the loop and the status is read again (a run of the member's that is live shows as running there, and the panel waits for it through the status).
    onError: (_err, vars) => {
      if (!mountedRef.current) return;
      if (vars.reqMeetingId !== scopeRef.current.meetingId || vars.reqTarget !== scopeRef.current.target || vars.reqEpoch !== epochRef.current) {
        return;
      }
      setAutoRun(null);
      lastRemaining.current = null;
      void refreshStatus(vars.reqMeetingId, vars.reqTarget);
    },
    onSettled: (_data, _err, vars) => {
      if (isLockActive(translateInFlightRef.current, vars.reqMeetingId, vars.reqTarget, vars.reqEpoch)) {
        translateInFlightRef.current = null;
      }
    },
  });
  const stop = useMutation({
    mutationFn: (vars: TranscriptRunVars) => orpc.meetings.translation.transcriptStop.call({ meetingId: vars.reqMeetingId }),
    onSuccess: (_result, vars) => {
      if (!mountedRef.current) return;
      if (vars.reqMeetingId !== scopeRef.current.meetingId || vars.reqTarget !== scopeRef.current.target || vars.reqEpoch !== epochRef.current) {
        return;
      }
      setAutoRun(null);
      lastRemaining.current = null;
      return refresh(vars.reqMeetingId, vars.reqTarget);
    },
    onError: (_err, vars) => {
      if (!mountedRef.current) return;
      if (vars.reqMeetingId !== scopeRef.current.meetingId || vars.reqTarget !== scopeRef.current.target || vars.reqEpoch !== epochRef.current) {
        return;
      }
      setAutoRun(null);
      lastRemaining.current = null;
      void refreshStatus(vars.reqMeetingId, vars.reqTarget);
    },
    onSettled: (_data, _err, vars) => {
      if (isLockActive(stopInFlightRef.current, vars.reqMeetingId, vars.reqTarget, vars.reqEpoch)) {
        stopInFlightRef.current = null;
      }
    },
  });

  const translateResetRef = useRef(translate.reset);
  translateResetRef.current = translate.reset;
  const stopResetRef = useRef(stop.reset);
  stopResetRef.current = stop.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      translateInFlightRef.current = null;
      stopInFlightRef.current = null;
      lastRemaining.current = null;
    };
  }, []);

  // Immediately stop/reset batch state and bump epoch whenever meetingId or target changes so navigating
  // from Meeting A to Meeting B never fires transcriptTranslate unasked.
  useEffect(() => {
    if (scopeRef.current.meetingId === meetingId && scopeRef.current.target === target) return;
    scopeRef.current = { meetingId, target };
    epochRef.current += 1;
    translateInFlightRef.current = null;
    stopInFlightRef.current = null;
    setEpoch(epochRef.current);
    setAutoRun(null);
    lastRemaining.current = null;
    translateResetRef.current();
    stopResetRef.current();
  }, [meetingId, target]);

  const sameScope = scopeRef.current.meetingId === meetingId && scopeRef.current.target === target;
  const auto =
    sameScope &&
    autoRun !== null &&
    autoRun.meetingId === meetingId &&
    autoRun.target === target &&
    autoRun.epoch === epoch;
  const translateMatches =
    sameScope &&
    translate.variables?.reqMeetingId === meetingId &&
    translate.variables?.reqTarget === target &&
    translate.variables?.reqEpoch === epoch;
  const stopMatches =
    sameScope &&
    stop.variables?.reqMeetingId === meetingId &&
    stop.variables?.reqTarget === target &&
    stop.variables?.reqEpoch === epoch;

  const translatePending = translateMatches && translate.isPending;
  const stopPending = stopMatches && stop.isPending;
  const last = translateMatches ? translate.data : undefined;

  // Nothing to show before the server has answered for this meeting; a deployment without Meetings has no status data, so no panel at all.
  const data = status.data && status.data.meetingId === meetingId ? status.data : undefined;
  const blocked = data ? translateBlocked(data, ai.status) : null;

  // The next batch, while the one before it kept parts and lines are left. A batch that kept nothing more ends the loop, so a model that keeps skipping lines costs one request, not many.
  useEffect(() => {
    if (
      !mountedRef.current ||
      !sameScope ||
      !auto ||
      !autoRun ||
      translatePending ||
      stopPending ||
      isLockActive(translateInFlightRef.current, meetingId, target, autoRun.epoch) ||
      isLockActive(stopInFlightRef.current, meetingId, target, epochRef.current) ||
      !last
    ) {
      return;
    }
    if (
      scopeRef.current.meetingId !== meetingId ||
      scopeRef.current.target !== target ||
      epochRef.current !== autoRun.epoch ||
      translate.variables?.reqMeetingId !== meetingId ||
      translate.variables?.reqTarget !== target ||
      translate.variables?.reqEpoch !== autoRun.epoch
    ) {
      return;
    }
    if (
      blocked !== null ||
      last.state === 'failed' ||
      last.remaining === 0 ||
      (lastRemaining.current !== null && last.remaining >= lastRemaining.current)
    ) {
      setAutoRun(null);
      return;
    }
    lastRemaining.current = last.remaining;
    translateInFlightRef.current = { meetingId, target, epoch: autoRun.epoch };
    translate.mutate({ reqMeetingId: meetingId, reqTarget: target, reqEpoch: autoRun.epoch });
  }, [auto, autoRun, blocked, meetingId, target, sameScope, translatePending, stopPending, last, translate.mutate, translate.variables]);

  if (!data) return null;
  // The language shown: the member's pick at once (the status of a new pick takes a moment and the panel keeps the previous one meanwhile), else what the server answered.
  const shown = target ?? data.to;
  const switching = status.isPlaceholderData;
  const targetMatches = !switching && data.to === shown;
  const running = translatePending || auto || stopPending || (targetMatches && data.state === 'running');
  const otherNames: Record<string, string> = { zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const label =
    shown === 'en'
      ? t('toEnglish')
      : shown === 'vi'
        ? t('toVietnamese')
        : tt('to', { language: safeLanguageName(otherNames, shown) });
  const begun = targetMatches && (data.translated > 0 || data.stale > 0);
  const finished = targetMatches && begun && data.remaining === 0;
  const progress = computeTranscriptProgress(data);
  const showProgress = targetMatches && data.chunksTotal > 0 && (begun || running);
  const countsText = showProgress
    ? t('workbench.counts', {
        percent: String(progress.percent),
        remaining: String(progress.remaining),
        stale: String(progress.stale),
      })
    : '';
  const cost = targetMatches ? (data.estimate?.cost ?? null) : null;
  const calls = targetMatches ? (data.estimate?.calls ?? 0) : 0;
  const failureCode = last?.state === 'failed' ? last.errorCode : targetMatches && data.state === 'failed' ? data.errorCode : null;
  const failure = failureCode !== null && !running ? knownCode(failureCode) : null;
  const translateError = translateMatches ? translate.error : null;
  const stopError = stopMatches ? stop.error : null;
  const error = stopError ?? (!running ? translateError : null);
  const errorCode = (error as { code?: unknown } | null)?.code;
  return (
    <div
      className="space-y-2 rounded-lg border p-3"
      aria-busy={running}
      data-testid="transcript-translation"
      data-stage={data.stage ?? undefined}
    >
      {targetMatches && data.chunksTotal > 0 && begun && (
        <p className="text-sm" role="status" data-testid="transcript-translation-progress">
          {t('progress', { done: String(data.chunksDone), total: String(data.chunksTotal) })}
        </p>
      )}
      {showProgress && (
        <div className="space-y-1" data-testid="transcript-translation-progressbar-wrap">
          <div
            role="progressbar"
            aria-label={t('workbench.progressLabel')}
            aria-valuenow={progress.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuetext={countsText}
            aria-describedby={countsId}
            className="h-2 w-full overflow-hidden rounded-full bg-muted"
            data-testid="transcript-translation-progressbar"
          >
            <div className="h-full bg-primary transition-[width] duration-200" style={{ width: `${progress.percent}%` }} />
          </div>
          <p id={countsId} className="text-xs text-muted-foreground" data-testid="transcript-translation-counts">
            {countsText}
          </p>
        </div>
      )}
      {targetMatches && data.stale > 0 && <p className="text-xs text-warning">{t('stale', { count: String(data.stale) })}</p>}
      {/* Whenever there is a choice, also when this language is finished or a run is going (the picker is disabled then): a second language is the main use of it. */}
      {hasChoice(data.targets) && onTarget && (
        <TranslationTargetPicker
          id={pickerId}
          targets={data.targets}
          value={shown}
          disabled={running || switching}
          onChange={(to) => {
            if (
              !sameScope ||
              running ||
              switching ||
              isLockActive(translateInFlightRef.current, meetingId, target, epochRef.current) ||
              isLockActive(stopInFlightRef.current, meetingId, target, epochRef.current)
            ) {
              return;
            }
            const nextTarget = pickedTarget(to, data.targets);
            if (nextTarget === target) return;
            // A new language is a new request: the answer or the failure of the one before is not shown beside it.
            epochRef.current += 1;
            translateInFlightRef.current = null;
            stopInFlightRef.current = null;
            setEpoch(epochRef.current);
            translateResetRef.current();
            stopResetRef.current();
            setAutoRun(null);
            lastRemaining.current = null;
            onTarget(nextTarget);
          }}
        />
      )}
      {running ? (
        <div className="space-y-2">
          <p role="status" className="text-xs">
            {t('running')}
          </p>
          <p className="text-xs text-muted-foreground">{t('stopHint')}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={stopPending}
            disabled={stopPending}
            data-testid="transcript-translation-stop"
            onClick={() => {
              if (!sameScope || stopPending || isLockActive(stopInFlightRef.current, meetingId, target, epochRef.current)) {
                return;
              }
              const nextEpoch = epochRef.current + 1;
              epochRef.current = nextEpoch;
              translateInFlightRef.current = null;
              stopInFlightRef.current = { meetingId, target, epoch: nextEpoch };
              setEpoch(nextEpoch);
              setAutoRun(null);
              lastRemaining.current = null;
              stopResetRef.current();
              stop.mutate({ reqMeetingId: meetingId, reqTarget: target, reqEpoch: nextEpoch });
            }}
          >
            {t('stop')}
          </Button>
        </div>
      ) : finished ? (
        <p className="text-xs text-muted-foreground" role="status">
          {t('done')}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            type="button"
            size="sm"
            variant={begun ? 'outline' : 'default'}
            className="max-md:min-h-11"
            loading={translatePending}
            disabled={translatePending || stopPending || switching}
            blockedReason={blocked !== null ? t(`blocked.${blocked}`) : null}
            blockedReasonId={blockedId}
            data-testid="transcript-translation-run"
            onClick={() => {
              if (
                !sameScope ||
                blocked !== null ||
                switching ||
                running ||
                translatePending ||
                stopPending ||
                isLockActive(translateInFlightRef.current, meetingId, target, epochRef.current) ||
                isLockActive(stopInFlightRef.current, meetingId, target, epochRef.current)
              ) {
                return;
              }
              const nextEpoch = epochRef.current + 1;
              epochRef.current = nextEpoch;
              translateInFlightRef.current = { meetingId, target, epoch: nextEpoch };
              stopInFlightRef.current = null;
              setEpoch(nextEpoch);
              stopResetRef.current();
              translateResetRef.current();
              lastRemaining.current = targetMatches ? data.remaining : null;
              setAutoRun({ meetingId, target, epoch: nextEpoch });
              translate.mutate({ reqMeetingId: meetingId, reqTarget: target, reqEpoch: nextEpoch });
            }}
          >
            {begun ? t('continue') : label}
          </AiActionButton>
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="translation-blocked">
              {t(`blocked.${blocked}`)}
            </span>
          )}
          {blocked === null && targetMatches && data.estimate !== null && calls > 0 && (
            <span className="text-xs text-muted-foreground">{cost !== null ? t('estimate', { calls: String(calls), cost: f.aiAmount(cost) }) : t('estimateCalls', { calls: String(calls) })}</span>
          )}
        </div>
      )}
      {failure && <ErrorText>{`${t('failed')} ${t(`codes.${failure}`)}`}</ErrorText>}
      {error && !stopPending && <ErrorText>{knownCode(errorCode) !== 'default' ? t(`codes.${knownCode(errorCode) as KnownCode}`) : errorMessage(error)}</ErrorText>}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
