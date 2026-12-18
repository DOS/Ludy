// SPDX-License-Identifier: AGPL-3.0-only
// The machine translation of a meeting's summary on its page (meetings integrations E1, #3184, plan section 7a). Any reader can ask for a translation of the summary they read, and
// the recorder for their own draft: the button says the language it will translate into (the other of Vietnamese and English), what it is expected to cost and, when it cannot be
// pressed, why. Vy translates on the click; the answer is the member's alone, shown beside the original as "Bản dịch máy" and never in its place. A line the checks refused shows
// the original with a fixed word; a line with a mark shows the translation and the mark. A translation is never shared, mailed or turned into a task from here.
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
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

// The picker of the language to translate into (E3, #3186): shown only when the server offers more than the other language of the pair, so a deployment that has switched none on sees no new control. Each
// name is written in its own language, whatever the screen's.
export function TranslationTargetPicker({ id, targets, value, onChange, disabled }: { id: string; targets: readonly TranslationTarget[]; value: TranslationTarget; onChange: (to: TranslationTarget) => void; disabled?: boolean }) {
  const t = useTranslations('meetings.translationTargets');
  // Literal keys, one by one: a template key over the whole union makes the type checker build a big key union for every use of the translator.
  const names: Record<TranslationTarget, string> = { en: t('names.en'), vi: t('names.vi'), zh: t('names.zh'), ja: t('names.ja'), ko: t('names.ko') };
  return (
    <div className="flex items-center gap-2" data-testid="translation-target">
      <Label htmlFor={id} className="text-xs text-muted-foreground">
        {t('label')}
      </Label>
      <NativeSelect id={id} value={value} disabled={disabled === true} onChange={(e) => onChange(e.target.value as TranslationTarget)} className="w-auto max-md:min-h-11">
        {targets.map((to) => (
          <NativeSelectOption key={to} value={to} lang={langTag(to)}>
            {names[to]}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.key() });
};
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'TRANSLATE_TIMEOUT', 'TRANSLATE_FAILED', 'TRANSLATE_UNPARSABLE', 'TRANSLATE_EMPTY', 'TRANSLATE_TOO_LONG', 'TRANSLATE_NOTHING', 'TRANSLATION_STALE'] as const;

const COPY_FEEDBACK_MS = 4000;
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
    return (
      <>
        <span>{s.text}</span>
        {s.codes.map((code) => (
          <Badge key={code} variant="outline" className="ml-1" data-testid="translation-mark">
            {t(`marks.${code as KnownMark}`)}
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
  const [epoch, setEpoch] = useState(0);
  // The language the member picked; none until they do (the server then takes the other language of the pair, as before the picker).
  const [picked, setPicked] = useState<TranslationTarget | undefined>(undefined);
  const [reviewFilter, setReviewFilter] = useState<TranslationReviewFilter>('all');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sameScope = scopeRef.current === scopeKey;
  const activePicked = sameScope ? picked : undefined;
  const activeFilter: TranslationReviewFilter = sameScope ? reviewFilter : 'all';
  const activeCopyState = sameScope ? copyState : 'idle';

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
  const ask = useMutation({
    mutationFn: (vars: TranslateVars): Promise<Translated> =>
      orpc.meetings.translation.translate.call({ meetingId: vars.reqMeetingId, stage: vars.reqStage, ...(vars.reqPicked ? { to: vars.reqPicked } : {}) }),
    onSuccess: () => {
      if (mountedRef.current) refresh();
    },
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const clearCopyFeedback = () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  };

  useEffect(() => {
    if (scopeRef.current === scopeKey) return;
    scopeRef.current = scopeKey;
    epochRef.current += 1;
    setEpoch(epochRef.current);
    setPicked(undefined);
    setReviewFilter('all');
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
    ask.reset();
  }, [scopeKey, ask.reset]);

  // Nothing to show before the server has answered for this meeting and stage; a deployment without Vy for meetings has no status data, so no panel at all.
  const statusData = status.data && status.data.meetingId === meetingId && status.data.stage === stage ? status.data : undefined;
  if (!statusData) return null;
  const blocked = translateBlocked(statusData, ai.status);
  // The member's own translation into the language shown (one per stage and language).
  // The language shown: the member's pick at once (the status of a new pick takes a moment to arrive and the card keeps the previous one meanwhile), else what the server answered.
  const shown = activePicked ?? statusData.to;
  const switching = status.isPlaceholderData;
  const mineData = mine.data && mine.data.meetingId === meetingId ? mine.data : undefined;
  const versionsData = versions.data && versions.data.meetingId === meetingId ? versions.data : undefined;
  const translation = mineData?.translations.find((x) => x.stage === stage && x.to === shown);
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
  const otherNames = { zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const label = shown === 'en' ? t('toEnglish') : shown === 'vi' ? t('toVietnamese') : tt('to', { language: otherNames[shown] });
  const cost = statusData.estimate?.cost ?? null;
  const segmentSummary = translation ? summarizeTranslationSegments(translation, original) : null;

  const handleCopyTranslation = () => {
    if (!translation) return;
    const text = formatTranslatedSummaryCopy({
      translation,
      original,
      labels: {
        header: t('workbench.copyHeader', { language: allNames[translation.to] }),
        staleNote: translation.stale ? t('stale') : undefined,
        decisionsHeading: t('workbench.decisionsHeading'),
        itemsHeading: t('workbench.itemsHeading'),
        refusedNote: t('refused'),
        markLabel: (code) => (isKnownMark(code) ? t(`marks.${code}`) : null),
        privateNote: t('private'),
      },
    });
    const seq = ++copySeqRef.current;
    const reqScope = scopeKey;
    const settle = (ok: boolean) => {
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqScope) return;
      setCopyState(ok ? 'copied' : 'failed');
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current && copySeqRef.current === seq && scopeRef.current === reqScope) {
          setCopyState('idle');
        }
      }, COPY_FEEDBACK_MS);
    };
    void copyDeliveryText(text).then(settle, () => settle(false));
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
              className="ml-auto max-md:min-h-11"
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
                className="max-md:min-h-11"
                onClick={() => setReviewFilter('all')}
                data-testid="translation-filter-all"
              >
                {t('workbench.filterAll', { count: String(segmentSummary.total) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={activeFilter === 'needs_review' ? 'default' : 'outline'}
                aria-pressed={activeFilter === 'needs_review'}
                className="max-md:min-h-11"
                onClick={() => setReviewFilter('needs_review')}
                data-testid="translation-filter-needs-review"
              >
                {t('workbench.filterNeedsReview', { count: String(segmentSummary.needsReview) })}
              </Button>
            </div>
          )}
          <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="translation-copy-status">
            {activeCopyState === 'copied' && t('workbench.copied')}
            {activeCopyState === 'failed' && t('workbench.copyFailed')}
          </div>
          <TranslatedLines translation={translation} original={original} filter={activeFilter} />
          <p className="text-xs text-muted-foreground">{t('private')}</p>
        </div>
      )}
      {sharedVersion && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground" data-testid="translation-shared-available">
          {t('sharedAvailable', { language: allNames[sharedVersion.language] })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {hasChoice(statusData.targets) && (
          <TranslationTargetPicker
            id={pickerId}
            targets={statusData.targets}
            value={shown}
            disabled={askPending}
            onChange={(to) => {
              // A new language is a new request: the answer or the failure of the one before is not shown beside it.
              epochRef.current += 1;
              setEpoch(epochRef.current);
              ask.reset();
              setReviewFilter('all');
              clearCopyFeedback();
              setPicked(pickedTarget(to, statusData.targets));
            }}
          />
        )}
        <AiActionButton
          size="sm"
          variant={(translation && !translation.stale) || sharedVersion !== null ? 'outline' : 'default'}
          className="max-md:min-h-11"
          loading={askPending}
          disabled={askPending || switching}
          blockedReason={blocked !== null ? t(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          onClick={() => {
            const nextEpoch = epochRef.current + 1;
            epochRef.current = nextEpoch;
            setEpoch(nextEpoch);
            ask.mutate({ reqMeetingId: meetingId, reqStage: stage, reqPicked: activePicked, reqEpoch: nextEpoch });
          }}
        >
          {translation ? (translation.stale ? t('again') : t('againFresh')) : label}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="translation-blocked">
            {t(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
      </div>
      {/* Always in the page: the progress of the translation is announced when it starts and when it ends. */}
      <div role="status" aria-live="polite" className="empty:mb-0">
        {askPending && <p className="text-xs">{t('running')}</p>}
      </div>
      {failure && <ErrorText>{`${t('failed')} ${t(`codes.${failure}`)}`}</ErrorText>}
      {askError && <ErrorText>{errorMessage(askError)}</ErrorText>}
      {!translation && blocked === null && <p className="text-xs text-muted-foreground">{t('desc')}</p>}
    </div>
  );
}
