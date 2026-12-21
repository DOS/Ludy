// SPDX-License-Identifier: AGPL-3.0-only
// The machine translation of a meeting's summary on its page (meetings integrations E1, #3184, plan section 7a). Any reader can ask for a translation of the summary they read, and
// the recorder for their own draft: the button says the language it will translate into (the other of Vietnamese and English), what it is expected to cost and, when it cannot be
// pressed, why. Vy translates on the click; the answer is the member's alone, shown beside the original as "Bản dịch máy" and never in its place. A line the checks refused shows
// the original with a fixed word; a line with a mark shows the translation and the mark. A translation is never shared, mailed or turned into a task from here.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { Translated, TranslationSegment, TranslationStatus, TranslationTarget, Translations } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { hasChoice, langTag, pickedTarget } from '../lib/translation-targets.ts';
import {
  copyDeliveryText,
  formatTranslatedSummaryCopy,
  isTranslationSegmentNeedsReview,
  summarizeTranslationSegments,
  type TranslationReviewFilter,
} from '../lib/meeting-delivery-workbench.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../lib/ai-availability.ts';

type Stage = 'draft' | 'published';
// What the screen shows of the original it translates, so the translation can sit beside it line by line.
export interface TranslationOriginal {
  summary: string;
  decisions: readonly string[];
  items: ReadonlyArray<{ id: string; title: string }>;
}

// Why the button cannot be pressed, as a key under `meetings.results.translation`, or null when it can. The status is the server's (the switch, text to translate); the availability is the
// org's AI budget (aiOn false: no model on this system; state stop: a budget that covers meetings is spent). A stopped Vy is told by the refusal of the click.
export function translateBlocked(status: Pick<TranslationStatus, 'enabled' | 'reason'> | undefined, ai: AiAvailabilityStatus | undefined): 'off' | 'nothing' | 'noModel' | 'budget' | null {
  if (!status) return 'off';
  if (!status.enabled) return status.reason === 'nothing' ? 'nothing' : 'off';
  if (ai === 'off') return 'noModel';
  if (ai === 'budgetStop') return 'budget';
  return null;
}

function safeLanguageName(names: Readonly<Record<string, string>>, code: string): string {
  if (Object.hasOwn(names, code)) {
    const label = names[code];
    if (typeof label === 'string' && label !== '') return label;
  }
  return code;
}

// The picker of the language to translate into (E3, #3186): shown only when the server offers more than the other language of the pair, so a deployment that has switched none on sees no new control. Each
// name is written in its own language, whatever the screen's.
export function TranslationTargetPicker({ id, targets, value, onChange, disabled }: { id: string; targets: readonly TranslationTarget[]; value: TranslationTarget; onChange: (to: TranslationTarget) => void; disabled?: boolean }) {
  const t = useTranslations('meetings.translationTargets');
  // Literal keys, one by one: a template key over the whole union makes the type checker build a big key union for every use of the translator.
  const names: Record<TranslationTarget, string> = { en: t('names.en'), vi: t('names.vi'), zh: t('names.zh'), ja: t('names.ja'), ko: t('names.ko') };
  const handleChange = (nextValue: string) => {
    const matched = targets.find((to) => to === nextValue);
    if (matched !== undefined) onChange(matched);
  };
  return (
    <div className="flex items-center gap-2" data-testid="translation-target">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {t('label')}
      </Label>
      <NativeSelect id={id} value={value} disabled={disabled === true} onChange={(e) => handleChange(e.target.value)} className="w-auto max-md:min-h-11">
        {targets.map((to) => (
          <NativeSelectOption key={to} value={to} lang={langTag(to)}>
            {safeLanguageName(names, to)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}

const refreshTranslation = (meetingId: string) => {
  const input = { meetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.get.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
};

const refreshTranslationStatus = (meetingId: string) => {
  const input = { meetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
};

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const COPY_FEEDBACK_MS = 3_000;

const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'TRANSLATE_TIMEOUT', 'TRANSLATE_FAILED', 'TRANSLATE_UNPARSABLE', 'TRANSLATE_EMPTY', 'TRANSLATE_TOO_LONG', 'TRANSLATE_NOTHING', 'TRANSLATION_STALE'] as const;

const KNOWN_MARKS = ['NUMBER_DROPPED', 'NAME_ADDED', 'DATE_CHANGED'] as const;
type KnownMark = (typeof KNOWN_MARKS)[number];
const isKnownMark = (code: string): code is KnownMark => (KNOWN_MARKS as readonly string[]).includes(code);

// The translated lines beside their originals. A refused line keeps the original with a fixed word; a marked line keeps the translation with the mark.
function TranslatedLines({
  translation,
  original,
  filter = 'all',
}: {
  translation: Translations['translations'][number];
  original: TranslationOriginal;
  filter?: TranslationReviewFilter;
}) {
  const t = useTranslations('meetings.results.translation');
  const byKey = new Map<string, TranslationSegment>(translation.segments.map((s) => [s.key, s]));
  const line = (key: string, originalText: string) => {
    const s = byKey.get(key);
    if (!s) return null;
    if (filter === 'needs_review' && !isTranslationSegmentNeedsReview(s)) return null;
    if (s.state === 'refused') {
      return (
        <>
          <span>{originalText}</span> <span className="text-xs text-muted-foreground">({t('refused')})</span>
        </>
      );
    }
    const knownMarks: KnownMark[] = [];
    const seenMarks = new Set<KnownMark>();
    for (const code of s.codes) {
      if (isKnownMark(code) && !seenMarks.has(code)) {
        seenMarks.add(code);
        knownMarks.push(code);
      }
    }
    return (
      <>
        <span>{s.text}</span>
        {knownMarks.map((code) => (
          <Badge key={code} variant="outline" className="ml-1" data-testid="translation-mark">
            {t(`marks.${code}`)}
          </Badge>
        ))}
      </>
    );
  };
  const summary = line('summary', original.summary);
  const decisions = original.decisions.flatMap((d, i) => {
    const l = line(`decision:${i}`, d);
    return l ? [{ i, l }] : [];
  });
  const items = original.items.flatMap((item) => {
    const l = line(`item:${item.id}`, item.title);
    return l ? [{ id: item.id, l }] : [];
  });
  if (!summary && decisions.length === 0 && items.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="translation-filter-empty">
        {t('workbench.filterEmpty')}
      </p>
    );
  }
  return (
    <div className="space-y-2 text-sm" lang={langTag(translation.to)}>
      {summary && <p className="whitespace-pre-wrap">{summary}</p>}
      {decisions.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {decisions.map(({ i, l }) => (
            <li key={i}>{l}</li>
          ))}
        </ul>
      )}
      {items.length > 0 && (
        <ul className="list-disc space-y-1 pl-5">
          {items.map(({ id, l }) => (
            <li key={id}>{l}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface TranslateVars {
  reqMeetingId: string;
  reqStage: Stage;
  reqScopeKey: string;
  reqPicked: TranslationTarget | undefined;
  reqEpoch: number;
}

export function MeetingTranslation({ meetingId, stage, original }: { meetingId: string; stage: Stage; original: TranslationOriginal }) {
  const t = useTranslations('meetings.results.translation');
  const f = useFormat();
  const tt = useTranslations('meetings.translationTargets');
  const scopeKey = `${meetingId}:${stage}`;
  const scopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const inFlightRef = useRef<{ scopeKey: string; epoch: number } | null>(null);
  const [epoch, setEpoch] = useState(0);
  // The language the member picked; none until they do (the server then takes the other language of the pair, as before the picker).
  const [picked, setPicked] = useState<TranslationTarget | undefined>(undefined);
  const [reviewFilter, setReviewFilter] = useState<TranslationReviewFilter>('all');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copying, setCopying] = useState(false);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const freshResetPendingRef = useRef(false);

  const sameScope = scopeRef.current === scopeKey;
  const activePicked = sameScope ? picked : undefined;
  const activeFilter: TranslationReviewFilter = sameScope ? reviewFilter : 'all';
  const activeCopyState = sameScope ? copyState : 'idle';
  const activeCopying = sameScope ? copying : false;

  const status = useQuery({
    ...orpc.meetings.translation.status.queryOptions({ input: { meetingId, stage, ...(activePicked ? { to: activePicked } : {}) } }),
    ...READ_ONCE,
    placeholderData: keepPreviousData,
  });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const pickerId = useId();
  const mine = useQuery({ ...orpc.meetings.translation.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  // Check whether the recorder already published a shared translation for this meeting so readers see it before spending extra AI budget (#8238).
  const versions = useQuery({
    ...orpc.meetings.minutesVersion.get.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
    enabled: stage === 'published',
  });

  const statusData = status.data && status.data.meetingId === meetingId && status.data.stage === stage ? status.data : undefined;
  const validPicked = statusData ? pickedTarget(activePicked, statusData.targets) : activePicked;
  const shown = statusData ? (validPicked ?? statusData.to) : undefined;
  const mineData = mine.data && mine.data.meetingId === meetingId ? mine.data : undefined;
  const translation = shown ? mineData?.translations.find((x) => x.stage === stage && x.to === shown) : undefined;
  const segmentSummary = translation ? summarizeTranslationSegments(translation, original) : null;
  const needsReviewCount = segmentSummary?.needsReview ?? null;
  const shownRef = useRef<TranslationTarget | undefined>(shown);
  shownRef.current = shown;
  const needsReviewRef = useRef<number | null>(needsReviewCount);
  needsReviewRef.current = needsReviewCount;
  const prevTranslationScopeRef = useRef<string>(`${scopeKey}:${shown ?? ''}`);
  const prevTranslationRef = useRef<Translations['translations'][number] | undefined>(translation);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const clearCopyFeedback = useCallback(() => {
    clearCopyTimer();
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    setCopying(false);
    setCopyState('idle');
  }, [clearCopyTimer]);

  const ask = useMutation({
    mutationFn: (vars: TranslateVars): Promise<Translated> =>
      orpc.meetings.translation.translate.call({ meetingId: vars.reqMeetingId, stage: vars.reqStage, ...(vars.reqPicked ? { to: vars.reqPicked } : {}) }),
    onSuccess: (data, vars) => {
      if (data.state === 'ready' || data.errorCode === 'TRANSLATION_STALE') {
        refreshTranslation(vars.reqMeetingId);
      } else {
        refreshTranslationStatus(vars.reqMeetingId);
      }
      if (
        data.state === 'ready' &&
        mountedRef.current &&
        scopeRef.current === vars.reqScopeKey &&
        epochRef.current === vars.reqEpoch
      ) {
        clearCopyFeedback();
        freshResetPendingRef.current = true;
        if (needsReviewRef.current === 0) {
          setReviewFilter((current) => (current === 'needs_review' ? 'all' : current));
          freshResetPendingRef.current = false;
        }
      }
    },
    onError: (_err, vars) => {
      refreshTranslationStatus(vars.reqMeetingId);
    },
    onSettled: (_data, _err, vars) => {
      if (inFlightRef.current?.scopeKey === vars.reqScopeKey && inFlightRef.current?.epoch === vars.reqEpoch) {
        inFlightRef.current = null;
      }
    },
  });

  const askResetRef = useRef(ask.reset);
  askResetRef.current = ask.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlightRef.current = null;
      freshResetPendingRef.current = false;
      copySeqRef.current += 1;
      copyInFlightRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    epochRef.current += 1;
    inFlightRef.current = null;
    freshResetPendingRef.current = false;
    setEpoch(epochRef.current);
    setPicked(undefined);
    setReviewFilter('all');
    clearCopyFeedback();
    askResetRef.current();
  }, [scopeKey, clearCopyFeedback]);

  useEffect(() => {
    const currentKey = `${scopeKey}:${shown ?? ''}`;
    if (prevTranslationScopeRef.current !== currentKey) {
      const prevKey = prevTranslationScopeRef.current;
      prevTranslationScopeRef.current = currentKey;
      prevTranslationRef.current = translation;
      const prefix = `${scopeKey}:`;
      if (prevKey.startsWith(prefix) && prevKey.length > prefix.length && shown !== undefined) {
        clearCopyFeedback();
        setReviewFilter('all');
        freshResetPendingRef.current = false;
      }
      return;
    }
    const prev = prevTranslationRef.current;
    const changed = prev !== translation;
    prevTranslationRef.current = translation;

    if (changed && translation !== undefined && (prev !== undefined || freshResetPendingRef.current)) {
      clearCopyFeedback();
      if (needsReviewCount === 0) {
        setReviewFilter((current) => (current === 'needs_review' ? 'all' : current));
      }
      freshResetPendingRef.current = false;
    } else if (freshResetPendingRef.current && translation !== undefined && needsReviewCount === 0) {
      setReviewFilter((current) => (current === 'needs_review' ? 'all' : current));
      freshResetPendingRef.current = false;
    }
  }, [scopeKey, shown, translation, needsReviewCount, clearCopyFeedback]);

  // Nothing to show before the server has answered for this meeting and stage; a deployment without Vy for meetings has no status data, so no panel at all.
  if (!statusData || shown === undefined) return null;
  const blocked = translateBlocked(statusData, ai.status);
  // The member's own translation into the language shown (one per stage and language).
  const switching = status.isPlaceholderData;
  const versionsData = versions.data && versions.data.meetingId === meetingId ? versions.data : undefined;
  const allNames: Record<TranslationTarget, string> = { en: tt('names.en'), vi: tt('names.vi'), zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const sharedVersion = stage === 'published' ? (versionsData?.versions.find((v) => v.language === shown) ?? null) : null;
  const askMatches =
    sameScope &&
    ask.variables?.reqMeetingId === meetingId &&
    ask.variables?.reqStage === stage &&
    ask.variables?.reqEpoch === epoch;
  const askPending = askMatches && ask.isPending;
  const answer = askMatches ? ask.data : undefined;
  const askError = askMatches ? ask.error : null;
  const failure = answer?.state === 'failed' ? ((KNOWN_FAILURES as readonly string[]).includes(answer.errorCode ?? '') ? (answer.errorCode as (typeof KNOWN_FAILURES)[number]) : 'default') : null;
  // The button's words for the language shown: the long-standing ones for the pair, and "Dịch sang {language}" for the rest (literal keys, so the translator keeps its narrow type).
  const otherNames: Record<string, string> = { zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const label = shown === 'en' ? t('toEnglish') : shown === 'vi' ? t('toVietnamese') : tt('to', { language: safeLanguageName(otherNames, shown) });
  const cost = statusData.estimate?.cost ?? null;

  const isTranslateInFlight = () =>
    inFlightRef.current !== null &&
    inFlightRef.current.scopeKey === scopeKey &&
    inFlightRef.current.epoch === epochRef.current;

  const handleFilterChange = (nextFilter: TranslationReviewFilter) => {
    if (nextFilter === activeFilter) return;
    clearCopyFeedback();
    setReviewFilter(nextFilter);
  };

  const handleCopyTranslation = () => {
    if (!sameScope || copyInFlightRef.current || !translation) return;
    const text = formatTranslatedSummaryCopy({
      translation,
      original,
      labels: {
        header: t('workbench.copyHeader', { language: safeLanguageName(allNames, translation.to) }),
        staleNote: translation.stale ? t('stale') : undefined,
        decisionsHeading: t('workbench.decisionsHeading'),
        itemsHeading: t('workbench.itemsHeading'),
        refusedNote: t('refused'),
        markLabel: (code) => (isKnownMark(code) ? t(`marks.${code}`) : null),
        privateNote: t('private'),
      },
    });
    clearCopyTimer();
    copyInFlightRef.current = true;
    setCopying(true);
    const seq = ++copySeqRef.current;
    const reqScope = scopeKey;
    const reqTarget = translation.to;
    const settle = (ok: boolean) => {
      if (copySeqRef.current === seq) {
        copyInFlightRef.current = false;
      }
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqScope || shownRef.current !== reqTarget) return;
      setCopying(false);
      setCopyState(ok ? 'copied' : 'failed');
      clearCopyTimer();
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current && copySeqRef.current === seq && scopeRef.current === reqScope) {
          setCopyState('idle');
        }
      }, COPY_FEEDBACK_MS);
    };
    if (text.trim() === '') {
      settle(false);
      return;
    }
    let copyPromise: Promise<boolean>;
    try {
      copyPromise = Promise.resolve(copyDeliveryText(text));
    } catch {
      settle(false);
      return;
    }
    void copyPromise.then(settle, () => settle(false));
  };

  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="meeting-translation" data-stage={stage}>
      {translation && segmentSummary && (
        <div className="space-y-2" data-testid="translation-block">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('label')}</Badge>
            {translation.stale && <span className="text-xs text-warning">{t('stale')}</span>}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ml-auto max-md:min-h-11 max-md:min-w-11"
              disabled={activeCopying}
              onClick={handleCopyTranslation}
              data-testid="translation-copy"
            >
              {t('workbench.copy')}
            </Button>
          </div>
          {segmentSummary.total > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.filterLabel')} data-testid="translation-review-filters">
              <Button
                type="button"
                size="sm"
                variant={activeFilter === 'all' ? 'default' : 'outline'}
                aria-pressed={activeFilter === 'all'}
                className="max-md:min-h-11 max-md:min-w-11"
                onClick={() => handleFilterChange('all')}
                data-testid="translation-filter-all"
              >
                {t('workbench.filterAll', { count: String(segmentSummary.total) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={activeFilter === 'needs_review' ? 'default' : 'outline'}
                aria-pressed={activeFilter === 'needs_review'}
                className="max-md:min-h-11 max-md:min-w-11"
                onClick={() => handleFilterChange('needs_review')}
                data-testid="translation-filter-needs-review"
              >
                {t('workbench.filterNeedsReview', { count: String(segmentSummary.needsReview) })}
              </Button>
            </div>
          )}
          <div role="status" aria-live="polite" aria-atomic="true" className="text-xs text-muted-foreground empty:sr-only" data-testid="translation-copy-status">
            {activeCopyState === 'copied' && t('workbench.copied')}
            {activeCopyState === 'failed' && t('workbench.copyFailed')}
          </div>
          <TranslatedLines translation={translation} original={original} filter={activeFilter} />
          <p className="text-xs text-muted-foreground">{t('private')}</p>
        </div>
      )}
      {sharedVersion && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground" data-testid="translation-shared-available">
          {t('sharedAvailable', { language: safeLanguageName(allNames, sharedVersion.language) })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {hasChoice(statusData.targets) && (
          <TranslationTargetPicker
            id={pickerId}
            targets={statusData.targets}
            value={shown}
            disabled={askPending || switching}
            onChange={(to) => {
              if (askPending || switching || isTranslateInFlight()) return;
              // A new language is a new request: the answer or the failure of the one before is not shown beside it.
              epochRef.current += 1;
              inFlightRef.current = null;
              freshResetPendingRef.current = false;
              setEpoch(epochRef.current);
              askResetRef.current();
              setReviewFilter('all');
              clearCopyFeedback();
              setPicked(pickedTarget(to, statusData.targets));
            }}
          />
        )}
        <AiActionButton
          size="sm"
          variant={(translation && !translation.stale) || sharedVersion !== null ? 'outline' : 'default'}
          className="max-md:min-h-11 max-md:min-w-11"
          loading={askPending}
          disabled={askPending || switching}
          blockedReason={blocked !== null ? t(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          data-testid="translation-run"
          onClick={() => {
            if (!sameScope || blocked !== null || switching || askPending || isTranslateInFlight()) return;
            const nextEpoch = epochRef.current + 1;
            epochRef.current = nextEpoch;
            inFlightRef.current = { scopeKey, epoch: nextEpoch };
            setEpoch(nextEpoch);
            ask.mutate({ reqMeetingId: meetingId, reqStage: stage, reqScopeKey: scopeKey, reqPicked: validPicked, reqEpoch: nextEpoch });
          }}
        >
          {translation ? (translation.stale ? t('again') : t('againFresh')) : label}
        </AiActionButton>
        <span role="status" aria-live="polite" aria-atomic="true" className="text-xs text-muted-foreground empty:sr-only" id={blockedId} data-testid="translation-blocked-live">
          {blocked !== null && <span data-testid="translation-blocked">{t(`blocked.${blocked}`)}</span>}
        </span>
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
      </div>
      {/* Always in the page: the progress of the translation is announced when it starts and when it ends. */}
      <div role="status" aria-live="polite" aria-atomic="true" className="empty:mb-0" data-testid="translation-progress-status">
        {askPending && <p className="text-xs">{t('running')}</p>}
      </div>
      {failure && <ErrorText>{`${t('failed')} ${t(`codes.${failure}`)}`}</ErrorText>}
      {askError && <ErrorText>{errorMessage(askError)}</ErrorText>}
      {!translation && blocked === null && <p className="text-xs text-muted-foreground">{t('desc')}</p>}
    </div>
  );
}
