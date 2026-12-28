// SPDX-License-Identifier: AGPL-3.0-only
// The transcript of a meeting on its page (#2578, M4a). The recorder sees their draft, line by line with the time and the
// speaker, and corrects a line by hand; every other reader of the meeting sees only what was published. Vy's transcription (M4b)
// is the recorder's own Vy run in the background: the recorder starts it, it lands in the recorder's own Vy result, and the
// recorder's own click copies it here as the draft. Without AI (or with transcription off) there is no button and no
// transcript, and the recording and its playback work as before.
import { useMutation, useQuery } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import {
  TRANSCRIPT_SEGMENTS_MAX,
  TRANSCRIPT_SPEAKER_MAX,
  cleanSpeakerName,
  isGenericSpeakerLabel,
  plainSpeakerName,
  type SpeakerGuessAnswer,
  type SpeakerGuessItem,
  type SpeakerGuessStatus,
  type TranscriptRedacted,
  type TranscriptSegment,
  type TranslationTarget,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { Empty, ErrorText } from './ui.tsx';
import '../styles/meetings-ux.css';
import { DraftRedactionDialog, RedactionNudge, useRedactCandidatesQuery } from './meeting-redaction.tsx';
import { MarkError, useLineMarks } from './meeting-line-marks.tsx';
import { TranscriptTranslationPanel, TranslatedLine, useTranscriptParts } from './meeting-transcript-translation.tsx';
import { TranscriptAttach } from './meeting-transcript-attach.tsx';
import { TranscriptExport } from './meeting-transcript-export.tsx';
import { WordFixOffer } from './meeting-transcript-word-fix.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { countHighlightedSegments, covers, ownSingleAt } from '../lib/highlights.ts';
import { isImeComposing } from '../lib/ime.ts';
import { platformTranscript } from '../lib/meeting-platform.ts';
import { activeTranscriptSegment, focusedSegment, type TranscriptFocus } from '../lib/transcript-focus.ts';
import { filterCounts, LINE_FILTERS, type LineFilter } from '../lib/transcript-filters.ts';
import {
  aggregateSpeakers,
  copyTranscriptQuote,
  filterTranscriptSegments,
  foldSegmentWords,
  formatTranscriptQuote,
  markMatches,
  parseSearchTerms,
  stepMatchIndex,
} from '../lib/transcript-search.ts';
import { changedWord, type WordFix } from '../lib/word-fix.ts';

// Reading a transcript is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

// 3725.4 seconds as 1:02:05; under an hour as 2:05.
export function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const whole = Math.floor(seconds);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

// Characters nobody sees: format and direction marks, controls, fillers that render blank and lone surrogates. A zero-width joiner in front of an emoji stays, since it joins two into one.
const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/gu;
const INVISIBLE_CHARS = /(?!\u200D)\p{Cf}|\u200D(?!\p{Extended_Pictographic})|(?![\t\n])\p{Cc}|\p{Cs}|[\u034F\u17B4\u17B5\u180B-\u180D\u180F]|[\u115F\u1160\u2800\u3164\uFFA0]/gu;
const VARIATION_SELECTORS = /[\uFE00-\uFE0F]/gu;

/** Typed transcript line text as it is sent: no invisible/control/BiDi/lone-surrogate characters, NFC normalized, trimmed; line breaks stay. Text with nothing to see is ''. */
export function cleanTranscriptText(value: string): string {
  const text = value.replace(LINE_BREAKS, '\n').replace(INVISIBLE_CHARS, '').normalize('NFC').trim();
  return text.replace(VARIATION_SELECTORS, '').trim() === '' ? '' : text;
}

function cleanTranscriptSpeaker(value: string): string {
  return cleanSpeakerName(value.normalize('NFC'));
}

// Precomputed idle row button class strings (#7712): avoids calling cva/twMerge thousands of times per 5,000-line render
// while keeping identical classes, focus rings and 44px mobile touch targets as <Button>.
const ROW_ACTION_BUTTON_CLASS = buttonVariants({ size: 'sm', variant: 'ghost', className: 'max-md:min-h-11' });
const ROW_SHOW_IN_CONTEXT_BUTTON_CLASS = buttonVariants({ size: 'xs', variant: 'ghost', className: 'ml-auto max-md:min-h-11' });
const ROW_COPY_BUTTON_AUTO_CLASS = buttonVariants({ size: 'xs', variant: 'ghost', className: 'ml-auto max-md:min-h-11' });
const ROW_COPY_BUTTON_CLASS = buttonVariants({ size: 'xs', variant: 'ghost', className: 'max-md:min-h-11' });
const ROW_MARK_BUTTON_AUTO_CLASS = buttonVariants({ size: 'xs', variant: 'ghost', className: 'ml-auto max-md:min-h-11' });
const ROW_MARK_BUTTON_CLASS = buttonVariants({ size: 'xs', variant: 'ghost', className: 'max-md:min-h-11' });

// Placeholder substituted with the formatted clock time so IntlMessageFormat runs once per transcript instead of per row (#7712).
const TIME_PLACEHOLDER = '__LUDY_TIME__';

// What a line's highlight props and hoisted callbacks look like (#4819, #6546).
type TranscriptTranslator = ReturnType<typeof useTranslations<'meetings.transcript'>>;
type HighlightsTranslator = ReturnType<typeof useTranslations<'meetings.highlights'>>;
type TranslationPart = Parameters<typeof TranslatedLine>[0]['part'];

export interface TranscriptRowLabels {
  edit: string;
  mergeUp: string;
  corrected: string;
  mark: string;
  marked: string;
  markHint: string;
  showInContext: string;
  copyQuote: string;
  copiedQuote: string;
  seekToTemplate: string;
  editLineTemplate: string;
  mergeUpLineTemplate: string;
  markLineTemplate: string;
  unmarkLineTemplate: string;
  copyQuoteLineTemplate: string;
  copiedQuoteLineTemplate: string;
}

export interface SaveLineInput {
  segmentId: string;
  beforeText: string;
  text?: string | undefined;
  speakerLabel?: string | undefined;
}

export interface LineProps {
  segment: TranscriptSegment;
  editable: boolean;
  focused: boolean;
  focusToken?: number | undefined;
  searchQuery?: string | undefined;
  searchMatchActive?: boolean | undefined;
  searchNavToken?: number | undefined;
  copied?: boolean | undefined;
  onCopyQuote?: ((segment: TranscriptSegment) => void) | undefined;
  active?: boolean | undefined;
  autoFollow?: boolean | undefined;
  markable: boolean;
  markCovered: boolean;
  markPressed: boolean;
  markBusy: boolean;
  onMarkClick: (startSeconds: number, shift: boolean) => void;
  onShow?: ((segmentId: string) => void) | undefined;
  onSeek?: ((second: number) => void) | undefined;
  onSave: (input: SaveLineInput) => Promise<void>;
  previousSegmentId?: string | undefined;
  previousSpeakerLabel?: string | undefined;
  mergingUp?: boolean | undefined;
  onMergeUp?: ((firstSegmentId: string, secondSegmentId: string, confirmDifferentSpeaker: boolean) => Promise<boolean | void>) | undefined;
  translationPart?: TranslationPart | undefined;
  translationTo?: string | undefined;
  labels?: TranscriptRowLabels | undefined;
  t: TranscriptTranslator;
  th: HighlightsTranslator;
}

interface TranscriptLineEditorProps {
  segment: TranscriptSegment;
  time: string;
  onSeek?: ((second: number) => void) | undefined;
  onShow?: ((segmentId: string) => void) | undefined;
  onSave: (input: SaveLineInput) => Promise<void>;
  onClose: () => void;
  labels?: TranscriptRowLabels | undefined;
  t: TranscriptTranslator;
}

// Mounted only while a single line is actively being edited (#7712), keeping idle rows free of editing state and effects.
function TranscriptLineEditor({ segment, time, onSeek, onShow, onSave, onClose, labels, t }: TranscriptLineEditorProps) {
  const [text, setText] = useState(segment.text);
  const [speaker, setSpeaker] = useState(segment.speakerLabel);
  const [textDirty, setTextDirty] = useState(false);
  const [speakerDirty, setSpeakerDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const saveReqRef = useRef(0);
  const segmentIdRef = useRef(segment.id);
  segmentIdRef.current = segment.id;
  const prevServerRef = useRef({ id: segment.id, text: segment.text, speakerLabel: segment.speakerLabel });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevServerRef.current.id !== segment.id) {
      prevServerRef.current = { id: segment.id, text: segment.text, speakerLabel: segment.speakerLabel };
      savingRef.current = false;
      setText(segment.text);
      setSpeaker(segment.speakerLabel);
      setTextDirty(false);
      setSpeakerDirty(false);
      setSaveError(null);
      setSaving(false);
      return;
    }
    if (prevServerRef.current.text !== segment.text) {
      prevServerRef.current.text = segment.text;
      if (!textDirty) setText(segment.text);
    }
    if (prevServerRef.current.speakerLabel !== segment.speakerLabel) {
      prevServerRef.current.speakerLabel = segment.speakerLabel;
      if (!speakerDirty) setSpeaker(segment.speakerLabel);
    }
  }, [segment.id, segment.text, segment.speakerLabel, textDirty, speakerDirty]);

  const cleanedText = cleanTranscriptText(text);
  const cleanedSpeaker = cleanTranscriptSpeaker(speaker);
  const textChanged = cleanedText !== cleanTranscriptText(segment.text);
  const speakerChanged = cleanedSpeaker !== cleanTranscriptSpeaker(segment.speakerLabel);
  const unchanged = !textChanged && !speakerChanged;
  const canSave = !unchanged && cleanedText !== '' && cleanedSpeaker !== '';

  const handleSave = async () => {
    if (savingRef.current || saving || !canSave) return;
    savingRef.current = true;
    const reqId = ++saveReqRef.current;
    const targetSegmentId = segment.id;
    setSaving(true);
    setSaveError(null);
    try {
      await onSave({
        segmentId: targetSegmentId,
        beforeText: segment.text,
        ...(textChanged ? { text: cleanedText } : {}),
        ...(speakerChanged ? { speakerLabel: cleanedSpeaker } : {}),
      });
      if (!mountedRef.current || segmentIdRef.current !== targetSegmentId) return;
      onClose();
    } catch (err) {
      if (!mountedRef.current || segmentIdRef.current !== targetSegmentId) return;
      setSaveError(err);
    } finally {
      if (saveReqRef.current === reqId) {
        savingRef.current = false;
      }
      if (mountedRef.current && segmentIdRef.current === targetSegmentId) {
        setSaving(false);
      }
    }
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {onSeek ? (
          <button
            type="button"
            className="rounded px-1 font-mono underline-offset-2 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11"
            aria-label={labels ? labels.seekToTemplate.replace(TIME_PLACEHOLDER, time) : t('seekTo', { time })}
            onClick={() => onSeek(segment.startSeconds)}
            data-testid="transcript-seek"
          >
            {time}
          </button>
        ) : (
          <span className="font-mono">{time}</span>
        )}
        <Input
          aria-label={t('speaker')}
          value={speaker}
          maxLength={80}
          onChange={(e) => {
            const next = e.target.value;
            setSpeaker(next);
            setSpeakerDirty(next !== segment.speakerLabel);
          }}
          className="h-7 w-44 text-xs max-md:min-h-11"
        />
        {segment.corrected && <Badge variant="outline">{labels ? labels.corrected : t('corrected')}</Badge>}
        {onShow && (
          <button
            type="button"
            data-slot="button"
            className={ROW_SHOW_IN_CONTEXT_BUTTON_CLASS}
            data-testid="transcript-show-in-context"
            onClick={() => onShow(segment.id)}
          >
            {labels ? labels.showInContext : t('filters.showInContext')}
          </button>
        )}
      </div>
      <div className="space-y-2">
        <Textarea
          aria-label={t('text')}
          value={text}
          maxLength={4000}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            setTextDirty(next !== segment.text);
          }}
          rows={3}
        />
        {saveError !== null && <ErrorText>{errorMessage(saveError)}</ErrorText>}
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            loading={saving}
            disabled={!canSave || saving}
            onClick={() => void handleSave()}
          >
            {t('save')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            disabled={saving}
            onClick={() => {
              if (!savingRef.current && !saving) onClose();
            }}
          >
            {t('cancel')}
          </Button>
        </div>
      </div>
    </>
  );
}

export const TranscriptLine = memo(function Line({
  segment,
  editable,
  focused,
  focusToken,
  searchQuery,
  searchMatchActive = false,
  searchNavToken,
  copied = false,
  onCopyQuote,
  active = false,
  autoFollow = false,
  markable,
  markCovered,
  markPressed,
  markBusy,
  onMarkClick,
  onShow,
  onSeek,
  onSave,
  previousSegmentId,
  previousSpeakerLabel,
  mergingUp,
  onMergeUp,
  translationPart,
  translationTo,
  labels,
  t,
  th,
}: LineProps) {
  const [editing, setEditing] = useState(false);
  const [mergeState, setMergeState] = useState<{ key: string; confirm: boolean; error: unknown } | null>(null);
  const mergeKey = `${segment.id}:${previousSegmentId ?? ''}`;
  const mountedRef = useRef(true);
  const mergeKeyRef = useRef(mergeKey);
  mergeKeyRef.current = mergeKey;
  const mergeFlightRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const activeMerge = mergeState !== null && mergeState.key === mergeKey ? mergeState : null;
  const confirmMergeUp = activeMerge?.confirm ?? false;
  const mergeError = activeMerge?.error ?? null;
  // The line a search hit opened the page at: scrolled to the middle once and marked.
  const ref = useRef<HTMLLIElement | null>(null);
  // `focusToken` moves on every chapter click, so a click on the chapter of the line already marked scrolls to it again.
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView?.({ block: 'center' });
  }, [focused, focusToken]);

  useEffect(() => {
    if (searchMatchActive && searchNavToken !== undefined && searchNavToken > 0) {
      ref.current?.scrollIntoView?.({ block: 'center' });
    }
  }, [searchMatchActive, searchNavToken]);

  useEffect(() => {
    if (!active || !autoFollow) return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    ref.current?.scrollIntoView?.({
      block: 'nearest',
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
  }, [active, autoFollow]);

  const time = clock(segment.startSeconds);

  return (
    <li
      ref={ref}
      className={
        focused
          ? `meetings-transcript-line space-y-1 rounded-md border-s-2 ${active ? 'border-primary' : 'border-transparent'} bg-warning/15 px-2 py-2 text-sm`
          : searchMatchActive
            ? `meetings-transcript-line space-y-1 rounded-md border-s-2 ${active ? 'border-primary' : 'border-warning'} bg-warning/10 px-2 py-2 text-sm`
            : active
              ? 'meetings-transcript-line space-y-1 rounded-md border-s-2 border-primary bg-primary/10 px-2 py-2 text-sm'
              : markCovered
                ? 'meetings-transcript-line space-y-1 rounded-md border-s-2 border-transparent bg-primary/10 px-2 py-2 text-sm'
                : onShow
                  ? 'meetings-transcript-line space-y-1 rounded-md border-s-2 border-transparent bg-accent/50 px-2 py-2 text-sm'
                  : 'meetings-transcript-line space-y-1 rounded-md border-s-2 border-transparent px-2 py-2 text-sm'
      }
      data-testid="transcript-line"
      {...(focused ? { 'aria-current': 'location' as const, 'data-focused': 'true' } : {})}
      {...(searchMatchActive ? { 'data-search-match-active': 'true' } : {})}
      {...(active ? { 'data-active-segment': 'true' } : {})}
      {...(markCovered ? { 'data-highlighted': 'true' } : {})}
    >
      {editing ? (
        <TranscriptLineEditor
          segment={segment}
          time={time}
          onSeek={onSeek}
          onShow={onShow}
          onSave={onSave}
          onClose={() => setEditing(false)}
          labels={labels}
          t={t}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {onSeek ? (
              // The time of a line goes to the start of the line in the recording (#4816); it only moves the player, playing stays the person's own click.
              <button
                type="button"
                className="rounded px-1 font-mono underline-offset-2 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11"
                aria-label={labels ? labels.seekToTemplate.replace(TIME_PLACEHOLDER, time) : t('seekTo', { time })}
                onClick={() => onSeek(segment.startSeconds)}
                data-testid="transcript-seek"
              >
                {time}
              </button>
            ) : (
              <span className="font-mono">{time}</span>
            )}
            <span className="font-medium text-foreground">{segment.speakerLabel}</span>
            {segment.corrected && <Badge variant="outline">{labels ? labels.corrected : t('corrected')}</Badge>}
            {onShow && (
              // In a filtered view (#4954): back to the full transcript at this line.
              <button
                type="button"
                data-slot="button"
                className={ROW_SHOW_IN_CONTEXT_BUTTON_CLASS}
                data-testid="transcript-show-in-context"
                onClick={() => onShow(segment.id)}
              >
                {labels ? labels.showInContext : t('filters.showInContext')}
              </button>
            )}
            {onCopyQuote && (
              <button
                type="button"
                data-slot="button"
                className={onShow ? ROW_COPY_BUTTON_CLASS : ROW_COPY_BUTTON_AUTO_CLASS}
                data-testid="transcript-copy-quote"
                aria-label={
                  copied
                    ? labels
                      ? labels.copiedQuoteLineTemplate.replace(TIME_PLACEHOLDER, time)
                      : t('copiedQuoteLine', { time })
                    : labels
                      ? labels.copyQuoteLineTemplate.replace(TIME_PLACEHOLDER, time)
                      : t('copyQuoteLine', { time })
                }
                onClick={() => onCopyQuote(segment)}
              >
                {copied ? (labels ? labels.copiedQuote : t('copiedQuote')) : labels ? labels.copyQuote : t('copyQuote')}
              </button>
            )}
            {markable && (
              <button
                type="button"
                data-slot="button"
                className={onShow || onCopyQuote ? ROW_MARK_BUTTON_CLASS : ROW_MARK_BUTTON_AUTO_CLASS}
                data-testid="transcript-highlight"
                aria-pressed={markPressed}
                aria-label={
                  markPressed
                    ? labels
                      ? labels.unmarkLineTemplate.replace(TIME_PLACEHOLDER, time)
                      : th('unmarkLine', { time })
                    : labels
                      ? labels.markLineTemplate.replace(TIME_PLACEHOLDER, time)
                      : th('markLine', { time })
                }
                title={labels ? labels.markHint : th('markHint')}
                disabled={markBusy}
                onClick={(e) => onMarkClick(segment.startSeconds, e.shiftKey)}
              >
                {markPressed ? (labels ? labels.marked : th('marked')) : labels ? labels.mark : th('mark')}
              </button>
            )}
          </div>
          <div className="space-y-1">
            <div className="flex items-start justify-between gap-3">
              <p className="whitespace-pre-wrap">
                {searchQuery
                  ? markMatches(segment.text, searchQuery).map((part, i) =>
                      part.mark ? (
                        <mark key={i} className="rounded bg-warning/25 px-0.5 text-foreground" data-testid="transcript-search-mark">
                          {part.text}
                        </mark>
                      ) : (
                        <span key={i}>{part.text}</span>
                      ),
                    )
                  : segment.text}
              </p>
              {editable && segment.stage === 'draft' && (
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  {previousSegmentId !== undefined && onMergeUp !== undefined && (
                    mergingUp ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        loading
                        disabled
                        aria-label={labels ? labels.mergeUpLineTemplate.replace(TIME_PLACEHOLDER, time) : t('mergeUpLine', { time })}
                        data-testid="transcript-merge-up"
                      >
                        {labels ? labels.mergeUp : t('mergeUp')}
                      </Button>
                    ) : (
                      <button
                        type="button"
                        data-slot="button"
                        className={ROW_ACTION_BUTTON_CLASS}
                        aria-label={labels ? labels.mergeUpLineTemplate.replace(TIME_PLACEHOLDER, time) : t('mergeUpLine', { time })}
                        data-testid="transcript-merge-up"
                        onClick={() => {
                          if (mergingUp || mergeFlightRef.current === mergeKey) return;
                          if (previousSpeakerLabel !== undefined && previousSpeakerLabel !== segment.speakerLabel) {
                            setMergeState({ key: mergeKey, confirm: true, error: null });
                            return;
                          }
                          const activeKey = mergeKey;
                          mergeFlightRef.current = activeKey;
                          setMergeState(null);
                          void onMergeUp(previousSegmentId, segment.id, false)
                            .catch((err) => {
                              if (!mountedRef.current || mergeKeyRef.current !== activeKey) return;
                              setMergeState({ key: activeKey, confirm: false, error: err });
                            })
                            .finally(() => {
                              if (mergeFlightRef.current === activeKey) mergeFlightRef.current = null;
                            });
                        }}
                      >
                        {labels ? labels.mergeUp : t('mergeUp')}
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    data-slot="button"
                    className={ROW_ACTION_BUTTON_CLASS}
                    aria-label={labels ? labels.editLineTemplate.replace(TIME_PLACEHOLDER, time) : t('editLine', { time })}
                    onClick={() => setEditing(true)}
                  >
                    {labels ? labels.edit : t('edit')}
                  </button>
                </div>
              )}
            </div>
            {confirmMergeUp && previousSegmentId !== undefined && onMergeUp !== undefined && (
              <div className="flex flex-wrap items-center gap-2 rounded border border-border bg-muted/40 p-2 text-xs" role="group" aria-label={t('mergeUpConfirm')} data-testid="transcript-merge-up-confirm">
                <span>{t('mergeUpDifferentSpeaker', { prevSpeaker: previousSpeakerLabel ?? segment.speakerLabel })}</span>
                <Button
                  type="button"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={Boolean(mergingUp)}
                  disabled={Boolean(mergingUp)}
                  onClick={() => {
                    if (mergingUp || mergeFlightRef.current === mergeKey) return;
                    const activeKey = mergeKey;
                    mergeFlightRef.current = activeKey;
                    setMergeState({ key: activeKey, confirm: true, error: null });
                    void onMergeUp(previousSegmentId, segment.id, true)
                      .then((ran) => {
                        if (ran === false) return;
                        if (!mountedRef.current || mergeKeyRef.current !== activeKey) return;
                        setMergeState((curr) => (curr && curr.key === activeKey ? null : curr));
                      })
                      .catch((err) => {
                        if (!mountedRef.current || mergeKeyRef.current !== activeKey) return;
                        setMergeState({ key: activeKey, confirm: true, error: err });
                      })
                      .finally(() => {
                        if (mergeFlightRef.current === activeKey) mergeFlightRef.current = null;
                      });
                  }}
                >
                  {t('mergeUpConfirm')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  disabled={Boolean(mergingUp)}
                  onClick={() => {
                    if (mergingUp || mergeFlightRef.current === mergeKey) return;
                    setMergeState((curr) => (curr && curr.key === mergeKey ? { ...curr, confirm: false } : null));
                  }}
                >
                  {t('cancel')}
                </Button>
              </div>
            )}
            {mergeError !== null && <ErrorText>{errorMessage(mergeError)}</ErrorText>}
          </div>
          {translationPart && translationTo !== undefined && <TranslatedLine part={translationPart} to={translationTo} />}
        </>
      )}
    </li>
  );
});

// A fixed code the kernel sent, in words; null for a code this screen does not know.
function codeText(t: ReturnType<typeof useTranslations>, code: unknown): string | null {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
      return t('vy.codes.AI_BUDGET_EXHAUSTED');
    case 'AI_STOPPED':
      return t('vy.codes.AI_STOPPED');
    case 'TRANSCRIBE_OFF':
      return t('vy.codes.TRANSCRIBE_OFF');
    case 'TRANSCRIBE_NO_BROKER':
      return t('vy.codes.TRANSCRIBE_NO_BROKER');
    case 'TRANSCRIBE_RUNNING':
      return t('vy.codes.TRANSCRIBE_RUNNING');
    case 'TRANSCRIBE_DONE':
      return t('vy.codes.TRANSCRIBE_DONE');
    case 'TRANSCRIBE_OTHER_RUNNING':
      return t('vy.codes.TRANSCRIBE_OTHER_RUNNING');
    case 'MEETING_NO_AUDIO':
      return t('vy.codes.MEETING_NO_AUDIO');
    case 'TRANSCRIPT_EMPTY':
      return t('vy.codes.TRANSCRIPT_EMPTY');
    case 'TRANSCRIPT_TOO_LONG':
      return t('vy.codes.TRANSCRIPT_TOO_LONG');
    case 'RUN_ENDED':
      return t('vy.codes.RUN_ENDED');
    case 'RUN_CANCELLED':
      return t('vy.codes.RUN_CANCELLED');
    default:
      return null;
  }
}

// A refusal as the recorder reads it: the words for its code, else the generic message.
function refusalText(t: ReturnType<typeof useTranslations>, error: unknown): string {
  return codeText(t, (error as { code?: unknown } | null)?.code) ?? errorMessage(error);
}

const DEFAULT_SPEAKER_LABEL_RE = /^(?:Người nói|Speaker)\s+\d+$/i;

const KNOWN_SPEAKER_GUESS_CODES = new Set([
  'SPEAKER_GUESS_BUSY',
  'SPEAKER_GUESS_TIMEOUT',
  'SPEAKER_GUESS_FAILED',
  'SPEAKER_GUESS_UNPARSABLE',
  'SPEAKER_GUESS_TOO_LONG',
  'SPEAKER_GUESS_NO_TARGETS',
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
]);

function speakerGuessErrorKey(
  code: string | null,
):
  | 'SPEAKER_GUESS_BUSY'
  | 'SPEAKER_GUESS_TIMEOUT'
  | 'SPEAKER_GUESS_FAILED'
  | 'SPEAKER_GUESS_UNPARSABLE'
  | 'SPEAKER_GUESS_TOO_LONG'
  | 'SPEAKER_GUESS_NO_TARGETS'
  | 'AI_BUDGET_EXHAUSTED'
  | 'AI_STOPPED'
  | 'default' {
  if (code !== null && KNOWN_SPEAKER_GUESS_CODES.has(code)) {
    return code as
      | 'SPEAKER_GUESS_BUSY'
      | 'SPEAKER_GUESS_TIMEOUT'
      | 'SPEAKER_GUESS_FAILED'
      | 'SPEAKER_GUESS_UNPARSABLE'
      | 'SPEAKER_GUESS_TOO_LONG'
      | 'SPEAKER_GUESS_NO_TARGETS'
      | 'AI_BUDGET_EXHAUSTED'
      | 'AI_STOPPED';
  }
  return 'default';
}

function safeEstimateTotalTokens(estimate: SpeakerGuessStatus['estimate']): number | null {
  if (!estimate) return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    !Number.isSafeInteger(inputTokens) ||
    !Number.isSafeInteger(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  ) {
    return null;
  }
  const sum = inputTokens + outputTokens;
  return Number.isSafeInteger(sum) && sum >= 0 ? sum : null;
}

const VALID_ESTIMATE_COST_RE = /^\d+(?:\.\d+)?$/;

function SpeakerGuessSection({
  status,
  busy,
  error,
  answer,
  visibleGuesses,
  renaming,
  onAsk,
  onApply,
  onDismiss,
}: {
  status: SpeakerGuessStatus;
  busy: boolean;
  error: string | null;
  answer: SpeakerGuessAnswer | null;
  visibleGuesses: readonly SpeakerGuessItem[];
  renaming: boolean;
  onAsk: () => void;
  onApply: (guess: SpeakerGuessItem) => void;
  onDismiss: (label: string) => void;
}) {
  const t = useTranslations('meetings.transcript');
  const f = useFormat();

  if (status.reason === 'not_recorder' || status.reason === 'not_draft' || status.reason === 'no_targets') {
    return null;
  }

  if (!status.available) {
    const reasonKey =
      status.reason === 'paused' || status.reason === 'budget' || status.reason === 'forbidden' || status.reason === 'transcribing'
        ? status.reason
        : 'off';
    return (
      <div className="space-y-1.5 rounded-md border border-border bg-background p-2.5" data-testid="speaker-guess-section">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled data-testid="speaker-guess-trigger">
            {t('speakers.vy.ask')}
          </Button>
          <span className="text-xs text-muted-foreground" data-testid="speaker-guess-blocked">
            {t(`speakers.vy.${reasonKey}`)}
          </span>
        </div>
      </div>
    );
  }

  const totalTokens = safeEstimateTotalTokens(status.estimate);
  const validCost =
    status.estimate !== null && typeof status.estimate.cost === 'string' && VALID_ESTIMATE_COST_RE.test(status.estimate.cost)
      ? status.estimate.cost
      : null;

  return (
    <div className="space-y-2 rounded-md border border-border bg-background p-2.5" data-testid="speaker-guess-section">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={busy}
          disabled={busy || renaming}
          onClick={onAsk}
          data-testid="speaker-guess-trigger"
        >
          {busy ? t('speakers.vy.asking') : t('speakers.vy.ask')}
        </Button>
        {totalTokens !== null && (
          <span className="text-xs text-muted-foreground" data-testid="speaker-guess-estimate">
            {validCost !== null
              ? t('speakers.vy.estimateCost', { tokens: f.number(totalTokens), cost: f.aiAmount(validCost) })
              : t('speakers.vy.estimateTokens', { tokens: f.number(totalTokens) })}
          </span>
        )}
      </div>
      {error && <ErrorText>{error}</ErrorText>}
      {answer && answer.state === 'none' && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="speaker-guess-none">
          {t('speakers.vy.none')}
        </p>
      )}
      {visibleGuesses.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{t('speakers.vy.hint')}</p>
          <ul className="space-y-1.5" data-testid="speaker-guess-list">
            {visibleGuesses.map((guess) => {
              const kindKey =
                guess.kind === 'attendee' ? 'speakers.attendeeTag' : guess.kind === 'contact' ? 'speakers.contactTag' : 'speakers.vy.guestTag';
              return (
                <li
                  key={guess.label}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-muted/20 p-2"
                  data-testid="speaker-guess-card"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{guess.label}</span>
                      <span className="text-muted-foreground">→</span>
                      <span className="font-medium text-foreground">{guess.suggestedName}</span>
                      <Badge variant="outline">{t(kindKey)}</Badge>
                      <Badge variant="outline">{t(`speakers.vy.confidence.${guess.confidence}`)}</Badge>
                      <span className="font-mono text-muted-foreground">{t('speakers.vy.citedAt', { time: clock(guess.seconds) })}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">{guess.reason}</p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      className="max-md:min-h-11"
                      disabled={renaming}
                      aria-label={t('speakers.vy.applyAria', { name: guess.suggestedName, label: guess.label })}
                      data-testid="speaker-guess-apply"
                      onClick={() => onApply(guess)}
                    >
                      {t('speakers.vy.apply')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      disabled={renaming}
                      aria-label={t('speakers.vy.dismissAria', { label: guess.label })}
                      data-testid="speaker-guess-dismiss"
                      onClick={() => onDismiss(guess.label)}
                    >
                      {t('speakers.vy.dismiss')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

// Compact bar on draft transcripts (#6565 Slice 1 & 2): batch-rename any draft speaker label to an attendee, linked CRM contact, or typed guest name, with optional Vy speaker guess and explicit confirmation before merging onto an existing speaker label.
export function SpeakerMergeBar({ meetingId, segments }: { meetingId: string; segments: readonly TranscriptSegment[] }) {
  const t = useTranslations('meetings.transcript');
  const tc = useTranslations('common');
  const guestInputId = useId();
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(0);
  const [scopeEpoch, setScopeEpoch] = useState(0);
  const prevMeetingIdRef = useRef(meetingId);
  const renameLockRef = useRef(false);
  const renameReqRef = useRef(0);
  const guessLockRef = useRef(false);
  const guessReqRef = useRef(0);
  const guestComposingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const meetingQuery = useQuery({ ...orpc.meetings.get.queryOptions({ input: { meetingId } }), staleTime: 60_000, refetchOnWindowFocus: false, retry: false });
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), staleTime: 60_000, refetchOnWindowFocus: false, retry: false });
  const linksQuery = useQuery({ ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }), staleTime: 60_000, refetchOnWindowFocus: false, retry: false });

  const speakers = useMemo(() => aggregateSpeakers(segments), [segments]);
  const speakersRef = useRef(speakers);
  speakersRef.current = speakers;

  const hasGenericSpeakers = useMemo(() => speakers.some((s) => isGenericSpeakerLabel(s.label)), [speakers]);
  const guessStatusQuery = useQuery({
    ...orpc.meetings.results.speakerGuessStatus.queryOptions({ input: { meetingId } }),
    enabled: hasGenericSpeakers,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const [selectedLabel, setSelectedLabel] = useState<string>(() => speakers.find((s) => DEFAULT_SPEAKER_LABEL_RE.test(s.label))?.label ?? speakers[0]?.label ?? '');
  useEffect(() => {
    if (speakers.length === 0) {
      setSelectedLabel('');
      return;
    }
    if (!speakers.some((s) => s.label === selectedLabel)) {
      setSelectedLabel(speakers.find((s) => DEFAULT_SPEAKER_LABEL_RE.test(s.label))?.label ?? speakers[0]!.label);
    }
  }, [speakers, selectedLabel]);

  const [guestName, setGuestName] = useState('');
  const [pendingMerge, setPendingMerge] = useState<{ label: string; name: string } | null>(null);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [dismissedGuessLabels, setDismissedGuessLabels] = useState<ReadonlySet<string>>(() => new Set());

  const quickPicks = useMemo(() => {
    const out: Array<{ name: string; kind: 'attendee' | 'contact' }> = [];
    const seen = new Set<string>();
    const add = (raw: string | null | undefined, kind: 'attendee' | 'contact') => {
      const cleaned = cleanTranscriptSpeaker(raw ?? '');
      if (!cleaned || seen.has(cleaned)) return;
      seen.add(cleaned);
      out.push({ name: cleaned, kind });
    };
    const members = orgQuery.data?.members ?? [];
    const byId = new Map(members.map((m) => [m.userId, m.displayName]));
    const meeting = meetingQuery.data;
    if (meeting) {
      add(byId.get(meeting.recorderUserId), 'attendee');
      for (const readerId of meeting.readers) add(byId.get(readerId), 'attendee');
    }
    for (const link of linksQuery.data ?? []) {
      if (link.kind === 'party') add(link.label, 'contact');
    }
    return out;
  }, [linksQuery.data, meetingQuery.data, orgQuery.data?.members]);

  const renameMutation = useMutation({
    mutationFn: (input: { targetMeetingId: string; epoch: number; reqId: number; label: string; name: string; confirmMerge?: boolean }) =>
      orpc.meetings.results.nameSpeaker.call({
        meetingId: input.targetMeetingId,
        label: input.label,
        name: input.name,
        ...(input.confirmMerge ? { confirmMerge: true } : {}),
      }),
    onSuccess: (res, vars) => {
      // Narrow to transcript.get for the mutated meeting: redactCandidates is a sensitive audit-logged scan and refetches when the redaction dialog opens (#7525).
      const input = { meetingId: vars.targetMeetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key({ input }) });
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== scopeEpochRef.current) return;
      setPendingMerge(null);
      setGuestName('');
      setDismissedGuessLabels((prev) => {
        if (prev.has(res.label)) return prev;
        const next = new Set(prev);
        next.add(res.label);
        return next;
      });
      setStatusText(t('speakers.renamed', { count: String(res.lines), from: res.label, to: res.name }));
    },
    onError: (err, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== scopeEpochRef.current) return;
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'SPEAKER_NAME_TAKEN' && !vars.confirmMerge) {
        setPendingMerge({ label: vars.label, name: vars.name });
      }
    },
    onSettled: (_data, _err, vars) => {
      if (renameReqRef.current === vars.reqId) {
        renameLockRef.current = false;
      }
    },
  });

  const guessMutation = useMutation({
    mutationFn: (input: { targetMeetingId: string; epoch: number; reqId: number }) =>
      orpc.meetings.results.speakerGuess.call({ meetingId: input.targetMeetingId }),
    onSuccess: (_res, vars) => {
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== scopeEpochRef.current) return;
      setDismissedGuessLabels(new Set());
    },
    onSettled: (_data, _err, vars) => {
      if (guessReqRef.current === vars.reqId) {
        guessLockRef.current = false;
      }
    },
  });

  const renameResetRef = useRef(renameMutation.reset);
  renameResetRef.current = renameMutation.reset;
  const guessResetRef = useRef(guessMutation.reset);
  guessResetRef.current = guessMutation.reset;
  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    scopeEpochRef.current += 1;
    setScopeEpoch(scopeEpochRef.current);
    renameLockRef.current = false;
    guessLockRef.current = false;
    guestComposingRef.current = false;
    const currentSpeakers = speakersRef.current;
    setSelectedLabel(currentSpeakers.find((s) => DEFAULT_SPEAKER_LABEL_RE.test(s.label))?.label ?? currentSpeakers[0]?.label ?? '');
    setGuestName('');
    setPendingMerge(null);
    setStatusText(null);
    setDismissedGuessLabels(new Set());
    renameResetRef.current();
    guessResetRef.current();
  }, [meetingId]);

  if (speakers.length === 0) return null;

  const renameMatchesMeeting = renameMutation.variables?.targetMeetingId === meetingId && renameMutation.variables.epoch === scopeEpoch;
  const guessMatchesMeeting = guessMutation.variables?.targetMeetingId === meetingId && guessMutation.variables.epoch === scopeEpoch;
  const renamePending = renameMatchesMeeting && renameMutation.isPending;
  const guessPending = guessMatchesMeeting && guessMutation.isPending;

  const submitLabelRename = (targetLabel: string, rawName: string, confirmMerge = false) => {
    const cleaned = cleanTranscriptSpeaker(rawName);
    if (!targetLabel || !cleaned || cleaned === targetLabel || renameLockRef.current || renamePending) return;
    setStatusText(null);
    if (!confirmMerge && speakers.some((s) => s.label !== targetLabel && plainSpeakerName(s.label) === plainSpeakerName(cleaned))) {
      setPendingMerge({ label: targetLabel, name: cleaned });
      return;
    }
    renameLockRef.current = true;
    const reqId = ++renameReqRef.current;
    renameMutation.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, reqId, label: targetLabel, name: cleaned, confirmMerge });
  };

  const submitRename = (rawName: string, confirmMerge = false) => submitLabelRename(selectedLabel, rawName, confirmMerge);

  const handleAskGuess = () => {
    if (guessLockRef.current || guessPending || renameLockRef.current || renamePending) return;
    guessLockRef.current = true;
    const reqId = ++guessReqRef.current;
    guessMutation.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, reqId });
  };

  const guessAnswer = guessMatchesMeeting ? (guessMutation.data ?? null) : null;
  const speakerSet = new Set(speakers.map((s) => s.label));
  const visibleGuesses = (guessAnswer?.guesses ?? []).filter((g) => speakerSet.has(g.label) && !dismissedGuessLabels.has(g.label));
  const guessError = guessMatchesMeeting && guessMutation.error
    ? errorMessage(guessMutation.error)
    : guessAnswer?.state === 'failed'
      ? t(`speakers.vy.codes.${speakerGuessErrorKey(guessAnswer.errorCode)}`)
      : guessStatusQuery.error
        ? errorMessage(guessStatusQuery.error)
        : null;

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (guestComposingRef.current) return;
    submitRename(guestName);
  };

  const availablePicks = quickPicks.filter((p) => p.name !== selectedLabel);
  const cleanedGuest = cleanTranscriptSpeaker(guestName);

  return (
    <section aria-label={t('speakers.title')} className="mb-3 space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs" data-testid="speaker-merge-bar">
      <div className="space-y-0.5">
        <h3 className="text-sm font-medium text-foreground">{t('speakers.title')}</h3>
        <p className="text-muted-foreground">{t('speakers.hint')}</p>
      </div>
      <div role="group" aria-label={t('speakers.pickSpeaker')} className="flex flex-wrap gap-1.5" data-testid="speaker-merge-labels">
        {speakers.map((s) => {
          const active = selectedLabel === s.label;
          return (
            <button
              key={s.label}
              type="button"
              aria-pressed={active}
              data-testid="speaker-pill"
              className={
                active
                  ? 'inline-flex min-h-8 items-center rounded-md border border-primary bg-primary px-2.5 py-1 font-medium text-primary-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11'
                  : 'inline-flex min-h-8 items-center rounded-md border border-border bg-background px-2.5 py-1 text-foreground hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11'
              }
              onClick={() => {
                setSelectedLabel(s.label);
                setPendingMerge(null);
                if (!renameLockRef.current && !renamePending) {
                  renameMutation.reset();
                }
              }}
            >
              {t('speakers.lineCount', { label: s.label, count: String(s.count) })}
            </button>
          );
        })}
      </div>
      {availablePicks.length > 0 && (
        <div role="group" aria-label={t('speakers.quickPicks')} className="flex flex-wrap items-center gap-1.5" data-testid="speaker-quick-picks">
          <span className="text-muted-foreground">{t('speakers.quickPicks')}:</span>
          {availablePicks.map((pick) => (
            <Button
              key={`${pick.kind}:${pick.name}`}
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={!selectedLabel || renamePending}
              data-testid={`speaker-pick-${pick.kind}`}
              onClick={() => submitRename(pick.name)}
            >
              <span>{pick.name}</span>
              <span className="ml-1 text-muted-foreground">({t(pick.kind === 'attendee' ? 'speakers.attendeeTag' : 'speakers.contactTag')})</span>
            </Button>
          ))}
        </div>
      )}
      <form onSubmit={handleFormSubmit} className="flex flex-wrap items-end gap-2">
        <div className="min-w-48 flex-1 space-y-1">
          <Label htmlFor={guestInputId}>{t('speakers.guestLabel')}</Label>
          <Input
            id={guestInputId}
            value={guestName}
            maxLength={TRANSCRIPT_SPEAKER_MAX}
            placeholder={t('speakers.guestPlaceholder')}
            className="h-9 bg-background text-xs max-md:min-h-11"
            onCompositionStart={() => {
              guestComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              guestComposingRef.current = false;
            }}
            onBlur={() => {
              guestComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (guestComposingRef.current || isImeComposing(e))) {
                e.preventDefault();
              }
            }}
            onChange={(e) => {
              setGuestName(e.target.value);
              setPendingMerge(null);
            }}
          />
        </div>
        <Button
          type="submit"
          size="sm"
          className="max-md:min-h-11"
          loading={renamePending}
          disabled={!selectedLabel || !cleanedGuest || cleanedGuest === selectedLabel}
          data-testid="speaker-rename-submit"
        >
          {t('speakers.apply')}
        </Button>
      </form>
      {hasGenericSpeakers && guessStatusQuery.error && !guessStatusQuery.data && (
        <div className="space-y-1.5 rounded-md border border-border bg-background p-2.5" data-testid="speaker-guess-section">
          <ErrorText>{errorMessage(guessStatusQuery.error)}</ErrorText>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={guessStatusQuery.isFetching}
            disabled={guessStatusQuery.isFetching}
            data-testid="speaker-guess-retry"
            onClick={() => {
              void guessStatusQuery.refetch({ cancelRefetch: false });
            }}
          >
            {tc('retry')}
          </Button>
        </div>
      )}
      {hasGenericSpeakers && guessStatusQuery.data && (
        <SpeakerGuessSection
          status={guessStatusQuery.data}
          busy={guessPending}
          error={guessError}
          answer={guessAnswer}
          visibleGuesses={visibleGuesses}
          renaming={renamePending}
          onAsk={handleAskGuess}
          onApply={(guess) => submitLabelRename(guess.label, guess.suggestedName)}
          onDismiss={(label) =>
            setDismissedGuessLabels((prev) => {
              const next = new Set(prev);
              next.add(label);
              return next;
            })
          }
        />
      )}
      {pendingMerge && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-border bg-background p-2" role="region" aria-label={t('speakers.confirmMergeTitle')} data-testid="speaker-merge-confirm">
          <span>{t('speakers.confirmMergeBody', { label: pendingMerge.label, name: pendingMerge.name })}</span>
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            loading={renamePending}
            data-testid="speaker-merge-confirm-yes"
            onClick={() => submitLabelRename(pendingMerge.label, pendingMerge.name, true)}
          >
            {t('speakers.confirmMergeYes')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            disabled={renamePending}
            onClick={() => {
              if (renameLockRef.current || renamePending) return;
              setPendingMerge(null);
            }}
          >
            {t('cancel')}
          </Button>
        </div>
      )}
      <p role="status" className="text-muted-foreground empty:hidden" data-testid="speaker-merge-status">
        {statusText}
      </p>
      {renameMatchesMeeting && renameMutation.error && !pendingMerge && <ErrorText>{errorMessage(renameMutation.error)}</ErrorText>}
    </section>
  );
}

// The recorder's own Vy transcribing this meeting: start it, see how it goes, copy the result into the draft. Shown to the recorder only, and only when this
// system transcribes at all (the status says so); nothing is shared with anyone from here.
const AUTO_TRANSCRIBE_POLL_MS = 120_000;

export function VyTranscribe({ meetingId, hasDraft }: { meetingId: string; hasDraft: boolean }) {
  const t = useTranslations('meetings.transcript');
  const tc = useTranslations('common');
  const mountedRef = useRef(true);
  const meetingIdRef = useRef(meetingId);
  meetingIdRef.current = meetingId;
  const scopeEpochRef = useRef(0);
  const [scopeEpoch, setScopeEpoch] = useState(0);
  const prevMeetingIdRef = useRef(meetingId);
  const startLockRef = useRef(false);
  const startReqRef = useRef(0);
  const stopLockRef = useRef(false);
  const stopReqRef = useRef(0);
  const copyLockRef = useRef(false);
  const copyReqRef = useRef(0);
  const autoPollUntilRef = useRef<number>(Date.now() + AUTO_TRANSCRIBE_POLL_MS);
  useEffect(() => {
    autoPollUntilRef.current = Date.now() + AUTO_TRANSCRIBE_POLL_MS;
  }, [meetingId]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const status = useQuery({
    ...orpc.meetings.transcript.status.queryOptions({ input: { meetingId } }),
    refetchInterval: (q) => {
      const data = q.state.data;
      if (data?.state === 'running') return 5000;
      if (data?.enabled && data.state === 'none' && !hasDraft && Date.now() < autoPollUntilRef.current) return 5000;
      return false;
    },
  });
  const refreshStatus = (targetMeetingId: string) => {
    // Only status changes on start/cancel; do not trigger the sensitive redactCandidates scan (#7525).
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key({ input: { meetingId: targetMeetingId } }) });
  };
  const refreshAfterCopy = (targetMeetingId: string) => {
    const input = { meetingId: targetMeetingId };
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) });
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key({ input }) });
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) });
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key({ input }) });
  };
  // Transcribing a meeting again after a finished run names itself (#6032): the recorder confirms on the screen, and only then is `confirmRedo` sent.
  const [askRedoMeetingId, setAskRedoMeetingId] = useState<string | null>(null);
  const askRedo = askRedoMeetingId === meetingId;
  const start = useMutation({
    mutationFn: (input: { targetMeetingId: string; epoch: number; reqId: number; confirmRedo: boolean }) =>
      orpc.meetings.transcript.start.call({
        meetingId: input.targetMeetingId,
        ...(input.confirmRedo ? { confirmRedo: true as const } : {}),
      }),
    onSuccess: (_res, vars) => {
      refreshStatus(vars.targetMeetingId);
      if (!mountedRef.current || vars.targetMeetingId !== meetingIdRef.current || vars.epoch !== scopeEpochRef.current) return;
      setAskRedoMeetingId(null);
    },
    onSettled: (_data, _err, vars) => {
      if (startReqRef.current === vars.reqId) {
        startLockRef.current = false;
      }
    },
  });
  // Stops the recorder's own run (#3033), so a lost job does not hold their slot until it expires.
  const stop = useMutation({
    mutationFn: (input: { targetMeetingId: string; epoch: number; reqId: number }) =>
      orpc.meetings.transcript.cancel.call({ meetingId: input.targetMeetingId }),
    onSuccess: (_res, vars) => {
      refreshStatus(vars.targetMeetingId);
    },
    onSettled: (_data, _err, vars) => {
      if (stopReqRef.current === vars.reqId) {
        stopLockRef.current = false;
      }
    },
  });
  const copy = useMutation({
    mutationFn: (input: { targetMeetingId: string; epoch: number; reqId: number; runId: string }) =>
      orpc.meetings.transcript.copyResult.call({ meetingId: input.targetMeetingId, runId: input.runId }),
    onSuccess: (_res, vars) => {
      refreshAfterCopy(vars.targetMeetingId);
    },
    onSettled: (_data, _err, vars) => {
      if (copyReqRef.current === vars.reqId) {
        copyLockRef.current = false;
      }
    },
  });

  const startResetRef = useRef(start.reset);
  startResetRef.current = start.reset;
  const stopResetRef = useRef(stop.reset);
  stopResetRef.current = stop.reset;
  const copyResetRef = useRef(copy.reset);
  copyResetRef.current = copy.reset;
  useEffect(() => {
    if (prevMeetingIdRef.current === meetingId) return;
    prevMeetingIdRef.current = meetingId;
    scopeEpochRef.current += 1;
    setScopeEpoch(scopeEpochRef.current);
    startLockRef.current = false;
    stopLockRef.current = false;
    copyLockRef.current = false;
    setAskRedoMeetingId(null);
    startResetRef.current();
    stopResetRef.current();
    copyResetRef.current();
  }, [meetingId]);

  const data = status.data;
  if (status.error && !data) {
    return (
      <Card data-testid="vy-transcribe">
        <CardHeader>
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('vy.title')}</CardTitle>
          <CardDescription className="text-xs text-muted-foreground">{t('vy.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <ErrorText>{refusalText(t, status.error)}</ErrorText>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            loading={status.isFetching}
            disabled={status.isFetching}
            data-testid="vy-transcribe-retry"
            onClick={() => {
              void status.refetch({ cancelRefetch: false });
            }}
          >
            {tc('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  }
  if (!data || !data.enabled) return null;

  const startMatchesMeeting = start.variables?.targetMeetingId === meetingId && start.variables.epoch === scopeEpoch;
  const stopMatchesMeeting = stop.variables?.targetMeetingId === meetingId && stop.variables.epoch === scopeEpoch;
  const copyMatchesMeeting = copy.variables?.targetMeetingId === meetingId && copy.variables.epoch === scopeEpoch;
  const startPending = startMatchesMeeting && start.isPending;
  const stopPending = stopMatchesMeeting && stop.isPending;
  const copyPending = copyMatchesMeeting && copy.isPending;
  const vyBusy = startPending || stopPending || copyPending;
  const anyVyLocked = () => startLockRef.current || stopLockRef.current || copyLockRef.current;
  const copySuccess = copyMatchesMeeting && copy.isSuccess;
  const mutationError =
    (startMatchesMeeting ? start.error : null) ??
    (copyMatchesMeeting ? copy.error : null) ??
    (stopMatchesMeeting ? stop.error : null);

  const running = data.state === 'running';
  return (
    <Card data-testid="vy-transcribe">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('vy.title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('vy.desc')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {status.error && (
          <div className="space-y-2">
            <ErrorText>{refusalText(t, status.error)}</ErrorText>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={status.isFetching}
              disabled={status.isFetching}
              data-testid="vy-transcribe-retry"
              onClick={() => {
                void status.refetch({ cancelRefetch: false });
              }}
            >
              {tc('retry')}
            </Button>
          </div>
        )}
        {running && (
          <div className="space-y-2">
            <p role="status">{t('vy.running')}</p>
            <p className="text-xs text-muted-foreground">{t('vy.stopHint')}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={stopPending}
              disabled={vyBusy}
              onClick={() => {
                if (anyVyLocked() || vyBusy) return;
                stopLockRef.current = true;
                const reqId = ++stopReqRef.current;
                start.reset();
                copy.reset();
                stop.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, reqId });
              }}
            >
              {t('vy.stop')}
            </Button>
          </div>
        )}
        {copySuccess && <p role="status">{t('vy.copied')}</p>}
        {data.state === 'ready' && data.runId && !copySuccess && (
          <div className="space-y-2">
            <p>{t('vy.ready')}</p>
            {hasDraft && <p className="text-xs text-muted-foreground">{t('vy.copyReplaces')}</p>}
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              loading={copyPending}
              disabled={vyBusy}
              onClick={() => {
                if (!data.runId || anyVyLocked() || vyBusy) return;
                copyLockRef.current = true;
                const reqId = ++copyReqRef.current;
                start.reset();
                stop.reset();
                copy.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, reqId, runId: data.runId });
              }}
            >
              {t('vy.copy')}
            </Button>
          </div>
        )}
        {data.state === 'failed' && <ErrorText>{`${t('vy.failed')} ${codeText(t, data.errorCode) ?? t('vy.codes.default')}`}</ErrorText>}
        {mutationError !== null && <ErrorText>{refusalText(t, mutationError)}</ErrorText>}
        {!running && askRedo && data.state === 'ready' && (
          <div className="space-y-2" role="group" aria-label={t('vy.restart')} data-testid="vy-redo-confirm">
            <p role="status">{t('vy.redoAsk')}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                loading={startPending}
                disabled={vyBusy}
                onClick={() => {
                  if (anyVyLocked() || vyBusy) return;
                  startLockRef.current = true;
                  const reqId = ++startReqRef.current;
                  start.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, reqId, confirmRedo: true });
                }}
              >
                {t('vy.redoYes')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                disabled={vyBusy}
                onClick={() => {
                  if (anyVyLocked() || vyBusy) return;
                  setAskRedoMeetingId(null);
                }}
              >
                {t('vy.redoNo')}
              </Button>
            </div>
          </div>
        )}
        {!running && !(askRedo && data.state === 'ready') && (
          <Button
            type="button"
            size="sm"
            variant={data.state === 'none' ? 'default' : 'outline'}
            className="max-md:min-h-11"
            loading={startPending}
            disabled={vyBusy}
            onClick={() => {
              if (anyVyLocked() || vyBusy) return;
              copy.reset();
              stop.reset();
              start.reset();
              // After a finished run the click only asks; a first transcription and a retry after a failed or stopped run start at once.
              if (data.state === 'ready') {
                setAskRedoMeetingId(meetingId);
                return;
              }
              startLockRef.current = true;
              const reqId = ++startReqRef.current;
              start.mutate({ targetMeetingId: meetingId, epoch: scopeEpochRef.current, reqId, confirmRedo: false });
            }}
          >
            {data.state === 'none' ? t('vy.start') : t('vy.restart')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

const SKELETON_ROWS = [
  ['w-11/12', 'w-3/4'],
  ['w-5/6', 'w-2/3'],
  ['w-full', 'w-1/2'],
  ['w-4/5', 'w-2/3'],
  ['w-11/12', null],
  ['w-3/4', 'w-5/6'],
] as const;

function TranscriptSkeleton({ label }: { label: string }) {
  return (
    <Card aria-busy="true" className="meetings-shimmer" data-testid="meeting-transcript-skeleton">
      <span className="sr-only">{label}</span>
      <CardHeader className="space-y-2">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-3.5 w-80 max-w-full" />
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="flex flex-wrap gap-2" aria-hidden="true">
          <Skeleton className="h-8 w-24 rounded-md" />
          <Skeleton className="h-8 w-24 rounded-md" />
          <Skeleton className="h-8 w-28 rounded-md" />
        </div>
        <ul className="divide-y" aria-hidden="true">
          {SKELETON_ROWS.map(([lineOne, lineTwo], i) => (
            <li key={i} className="space-y-2 py-2.5">
              <div className="flex items-center gap-2">
                <Skeleton className="h-3.5 w-10" />
                <Skeleton className="h-3.5 w-24" />
              </div>
              <Skeleton className={`h-4 ${lineOne}`} />
              {lineTwo !== null && <Skeleton className={`h-4 ${lineTwo}`} />}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

// `focusSecond`: a chapter or a cited line was clicked (#3844): the line that starts at that whole second (the named speaker's, when the click names one) is marked and scrolled to; `token` changes on each click.
// `platformCut`: the meeting's own flag that the platform's transcript was cut on import (#3922); without it the panel can only guess from the line count.
export function MeetingTranscript({
  meetingId,
  focusSegmentId,
  focusSecond,
  currentTimeSeconds = null,
  autoFollow = false,
  platformCut = false,
  onSeek,
  redaction,
}: {
  meetingId: string;
  // Given when a recording is loaded on the page (#4816): the time of each line becomes a button that moves the player to the start of the line.
  onSeek?: ((second: number) => void) | undefined;
  focusSegmentId?: string;
  focusSecond?: TranscriptFocus | undefined;
  currentTimeSeconds?: number | null | undefined;
  autoFollow?: boolean | undefined;
  platformCut?: boolean;
  redaction?: {
    queryEnabled: boolean;
    onOpen: () => void;
    lastRedacted: TranscriptRedacted | null;
    showDone: boolean;
    doneRef: RefObject<HTMLDivElement | null>;
    redactedEpoch?: number;
  };
}) {
  const t = useTranslations('meetings.transcript');
  const tc = useTranslations('common');
  const tp = useTranslations('meetings.platform');
  const th = useTranslations('meetings.highlights');
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const meetingEpochRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const query = useQuery({ ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const [localRedactOpen, setLocalRedactOpen] = useState(false);
  const [localLastRedacted, setLocalLastRedacted] = useState<TranscriptRedacted | null>(null);
  const [localRedactedEpoch, setLocalRedactedEpoch] = useState(0);
  const redactedEpoch = redaction?.redactedEpoch ?? localRedactedEpoch;
  const localDoneRef = useRef<HTMLDivElement | null>(null);
  const redactEnabled = redaction
    ? redaction.queryEnabled
    : Boolean(query.data?.isRecorder && query.data.stage === 'draft');
  const redactCandidatesQuery = useRedactCandidatesQuery(meetingId, redactEnabled);
  // The member's own translated parts beside the lines (E2, #3185); none until they asked.
  // The language the member picked to translate into (E3, #3186), shared by the panel and the lines under it; none until they pick.
  const [targetState, setTargetState] = useState<{ meetingId: string; value: TranslationTarget } | undefined>(undefined);
  const target = targetState?.meetingId === meetingId ? targetState.value : undefined;
  const handleTargetChange = useCallback(
    (next: TranslationTarget | undefined) => {
      setTargetState(next === undefined ? undefined : { meetingId, value: next });
    },
    [meetingId],
  );
  const translated = useTranscriptParts(meetingId, target);
  // The highlights of this meeting and the click on a line's button (#4819).
  const marks = useLineMarks(meetingId);
  // The filter picked above the lines (#4954) plus keyword search and speaker filter (#9662): a view over the lines the caller can already read, kept in this component only.
  const searchInputId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [lineFilter, setLineFilter] = useState<LineFilter | null>(null);
  const [highlightsOnly, setHighlightsOnly] = useState(false);
  const [selectedSpeaker, setSelectedSpeaker] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [matchIndex, setMatchIndex] = useState(0);
  const [searchNavToken, setSearchNavToken] = useState(0);
  const [copiedSegmentId, setCopiedSegmentId] = useState<string | null>(null);
  const [copyStatusText, setCopyStatusText] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyRequestSeqRef = useRef(0);
  // The line "show in context" opened: marked and scrolled to in the full transcript; `token` changes on each click.
  const [shown, setShown] = useState<{ id: string; token: number; since: number | undefined } | null>(null);
  // The word the recorder just fixed on a line (#6190): offered on the other lines of the draft.
  const [fixState, setFixState] = useState<(WordFix & { meetingId: string }) | null>(null);
  const fix = fixState?.meetingId === meetingId ? fixState : null;
  const [mergingSegment, setMergingSegment] = useState<{ meetingId: string; segmentId: string } | null>(null);
  const [mergeStatusState, setMergeStatusState] = useState<{ meetingId: string; text: string } | null>(null);
  const mergingRef = useRef(false);
  const mergeReqRef = useRef(0);
  const mergingSegmentId = mergingSegment?.meetingId === meetingId ? mergingSegment.segmentId : null;
  const mergeStatus = mergeStatusState?.meetingId === meetingId ? mergeStatusState.text : null;
  useEffect(() => {
    return () => {
      copyRequestSeqRef.current += 1;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);
  // Switching meetings or orgs resets local transcript filters, search, translation target, word-fix, merge state, and copy confirmation cleanly (#9662, #9701, #9993).
  useEffect(() => {
    copyRequestSeqRef.current += 1;
    meetingEpochRef.current += 1;
    mergingRef.current = false;
    setLocalRedactOpen(false);
    setLocalLastRedacted(null);
    setTargetState(undefined);
    setFixState(null);
    setMergingSegment(null);
    setMergeStatusState(null);
    setLineFilter(null);
    setHighlightsOnly(false);
    setSelectedSpeaker(null);
    setSearchQuery('');
    setMatchIndex(0);
    setSearchNavToken(0);
    setShown(null);
    setCopiedSegmentId(null);
    setCopyStatusText(null);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [meetingId]);
  // A chapter, action-item, search or commitment jump leaves the filtered view: the line it names may not pass the filter.
  useEffect(() => {
    setLineFilter(null);
    setHighlightsOnly(false);
    setSelectedSpeaker(null);
    setSearchQuery('');
    setMatchIndex(0);
    setSearchNavToken(0);
  }, [focusSecond?.token, focusSegmentId]);
  const counts = useMemo(() => filterCounts(query.data?.segments ?? []), [query.data?.segments]);
  const highlightedLineCount = useMemo(
    () => countHighlightedSegments(query.data?.segments ?? [], marks.highlights),
    [query.data?.segments, marks.highlights],
  );
  const effectiveHighlightsOnly = highlightsOnly && marks.highlights.length > 0;
  useEffect(() => {
    if (highlightsOnly && marks.highlights.length === 0) {
      setHighlightsOnly(false);
    }
  }, [highlightsOnly, marks.highlights.length]);
  const speakers = useMemo(() => aggregateSpeakers(query.data?.segments ?? []), [query.data?.segments]);
  const effectiveSpeaker = useMemo(
    () => (selectedSpeaker !== null && speakers.some((s) => s.label === selectedSpeaker) ? selectedSpeaker : null),
    [selectedSpeaker, speakers],
  );
  const searchTerms = useMemo(() => parseSearchTerms(searchQuery), [searchQuery]);
  const hasSearch = searchTerms.length > 0;
  const saveLineMutation = useMutation({
    mutationFn: (input: { meetingId: string; segmentId: string; text?: string; speakerLabel?: string }) =>
      orpc.meetings.transcript.correct.call({
        segmentId: input.segmentId,
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.speakerLabel !== undefined ? { speakerLabel: input.speakerLabel } : {}),
      }),
    onSuccess: (_res, vars) => {
      // Narrow to transcript.get for the edited meeting: redactCandidates is a sensitive audit-logged scan and refetches when the redaction dialog opens (#7525).
      const input = { meetingId: vars.meetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
      // The tracked words are counted from the lines (#4818).
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key({ input }) });
    },
  });
  const saveMutateRef = useRef(saveLineMutation.mutateAsync);
  saveMutateRef.current = saveLineMutation.mutateAsync;
  const canFixWordRef = useRef(false);
  canFixWordRef.current = Boolean(query.data?.isRecorder && query.data.stage === 'draft');
  const handleSaveLine = useCallback(async ({ segmentId, beforeText, text: nextText, speakerLabel }: SaveLineInput) => {
    const targetMeetingId = activeMeetingIdRef.current;
    const targetEpoch = meetingEpochRef.current;
    await saveMutateRef.current({
      meetingId: targetMeetingId,
      segmentId,
      ...(nextText !== undefined ? { text: nextText } : {}),
      ...(speakerLabel !== undefined ? { speakerLabel } : {}),
    });
    // The word the recorder fixed, for the offer to fix it on the other lines too (#6190).
    if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId || meetingEpochRef.current !== targetEpoch) {
      return;
    }
    if (canFixWordRef.current && nextText !== undefined) {
      const nextFix = changedWord(beforeText, nextText);
      setFixState(nextFix ? { ...nextFix, meetingId: targetMeetingId } : null);
    }
  }, []);
  const focusSecondTokenRef = useRef(focusSecond?.token);
  focusSecondTokenRef.current = focusSecond?.token;
  const handleShowInContext = useCallback((segmentId: string) => {
    setLineFilter(null);
    setHighlightsOnly(false);
    setSelectedSpeaker(null);
    setSearchQuery('');
    setMatchIndex(0);
    setSearchNavToken(0);
    setShown((prev) => ({ id: segmentId, token: (prev?.token ?? 0) + 1, since: focusSecondTokenRef.current }));
  }, []);
  const copyLabelsRef = useRef({
    copiedAt: (time: string) => t('quoteCopiedAt', { time }),
    failed: t('quoteCopyFailed'),
  });
  copyLabelsRef.current = {
    copiedAt: (time: string) => t('quoteCopiedAt', { time }),
    failed: t('quoteCopyFailed'),
  };
  const handleCopyQuote = useCallback((segment: TranscriptSegment) => {
    const seq = ++copyRequestSeqRef.current;
    const quote = formatTranscriptQuote(segment);
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    void copyTranscriptQuote(quote, clipboard).then((ok) => {
      if (copyRequestSeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopiedSegmentId(segment.id);
        setCopyStatusText(copyLabelsRef.current.copiedAt(clock(segment.startSeconds)));
        copyTimerRef.current = setTimeout(() => {
          if (copyRequestSeqRef.current !== seq) return;
          setCopiedSegmentId((curr) => (curr === segment.id ? null : curr));
          setCopyStatusText(null);
          copyTimerRef.current = null;
        }, 2000);
      } else {
        setCopiedSegmentId(null);
        setCopyStatusText(copyLabelsRef.current.failed);
      }
    });
  }, []);
  const marksClickRef = useRef(marks.click);
  marksClickRef.current = marks.click;
  const handleMarkClick = useCallback((startSeconds: number, shift: boolean) => {
    marksClickRef.current(startSeconds, shift);
  }, []);
  const onSeekRef = useRef(onSeek);
  onSeekRef.current = onSeek;
  const handleSeek = useCallback((second: number) => {
    onSeekRef.current?.(second);
  }, []);
  const mergeLinesMutation = useMutation({
    mutationFn: (input: { meetingId: string; epoch: number; firstSegmentId: string; secondSegmentId: string; confirmDifferentSpeaker?: boolean }) =>
      orpc.meetings.transcript.mergeLines.call({
        meetingId: input.meetingId,
        firstSegmentId: input.firstSegmentId,
        secondSegmentId: input.secondSegmentId,
        ...(input.confirmDifferentSpeaker ? { confirmDifferentSpeaker: true } : {}),
      }),
    onSuccess: (_res, vars) => {
      // Narrow to transcript.get for the merged meeting: redactCandidates is a sensitive audit-logged scan and refetches when the redaction dialog opens (#7525).
      const input = { meetingId: vars.meetingId };
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key({ input }) });
      if (!mountedRef.current || vars.meetingId !== activeMeetingIdRef.current || vars.epoch !== meetingEpochRef.current) {
        return;
      }
      setMergeStatusState({ meetingId: vars.meetingId, text: t('mergedUp') });
    },
  });
  const mergeMutateRef = useRef(mergeLinesMutation.mutateAsync);
  mergeMutateRef.current = mergeLinesMutation.mutateAsync;
  const handleMergeUp = useCallback(async (firstSegmentId: string, secondSegmentId: string, confirmDifferentSpeaker: boolean): Promise<boolean> => {
    if (mergingRef.current) return false;
    mergingRef.current = true;
    const reqId = ++mergeReqRef.current;
    const targetMeetingId = activeMeetingIdRef.current;
    const targetEpoch = meetingEpochRef.current;
    setMergingSegment({ meetingId: targetMeetingId, segmentId: secondSegmentId });
    setMergeStatusState(null);
    try {
      await mergeMutateRef.current({ meetingId: targetMeetingId, epoch: targetEpoch, firstSegmentId, secondSegmentId, confirmDifferentSpeaker });
      return true;
    } finally {
      if (mergeReqRef.current === reqId) {
        mergingRef.current = false;
      }
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId && meetingEpochRef.current === targetEpoch) {
        setMergingSegment((curr) =>
          curr && curr.meetingId === targetMeetingId && curr.segmentId === secondSegmentId ? null : curr,
        );
      }
    }
  }, []);
  const rowLabels = useMemo<TranscriptRowLabels>(
    () => ({
      edit: t('edit'),
      mergeUp: t('mergeUp'),
      corrected: t('corrected'),
      mark: th('mark'),
      marked: th('marked'),
      markHint: th('markHint'),
      showInContext: t('filters.showInContext'),
      copyQuote: t('copyQuote'),
      copiedQuote: t('copiedQuote'),
      seekToTemplate: t('seekTo', { time: TIME_PLACEHOLDER }),
      editLineTemplate: t('editLine', { time: TIME_PLACEHOLDER }),
      mergeUpLineTemplate: t('mergeUpLine', { time: TIME_PLACEHOLDER }),
      markLineTemplate: th('markLine', { time: TIME_PLACEHOLDER }),
      unmarkLineTemplate: th('unmarkLine', { time: TIME_PLACEHOLDER }),
      copyQuoteLineTemplate: t('copyQuoteLine', { time: TIME_PLACEHOLDER }),
      copiedQuoteLineTemplate: t('copiedQuoteLine', { time: TIME_PLACEHOLDER }),
    }),
    [t, th],
  );
  const transcript = query.data;
  const focusedId = (shown && shown.since === focusSecond?.token ? shown.id : undefined) ?? (focusSecond && transcript ? focusedSegment(transcript.segments, focusSecond)?.id : focusSegmentId);
  const preFoldedWords = useMemo(
    () => (hasSearch && transcript ? transcript.segments.map((segment) => foldSegmentWords(segment.text)) : null),
    [hasSearch, transcript],
  );
  const activeHighlights = effectiveHighlightsOnly ? marks.highlights : undefined;
  const visible = useMemo(
    () =>
      transcript
        ? filterTranscriptSegments(
            transcript.segments,
            {
              lineFilter,
              speaker: effectiveSpeaker,
              query: searchQuery,
              highlightsOnly: effectiveHighlightsOnly,
              ...(activeHighlights ? { highlights: activeHighlights } : {}),
            },
            preFoldedWords,
          )
        : [],
    [transcript, lineFilter, effectiveSpeaker, searchQuery, effectiveHighlightsOnly, activeHighlights, preFoldedWords],
  );
  const isFiltered = lineFilter !== null || effectiveSpeaker !== null || hasSearch || effectiveHighlightsOnly;
  const clampedMatchIndex = visible.length > 0 ? Math.min(matchIndex, visible.length - 1) : 0;
  const activeSearchMatchId = hasSearch && visible.length > 0 ? visible[clampedMatchIndex]?.id : undefined;
  const activeSearchQuery = hasSearch ? searchQuery : undefined;
  const stepMatch = (delta: -1 | 1) => {
    if (visible.length === 0) return;
    setMatchIndex((curr) => stepMatchIndex(Math.min(curr, visible.length - 1), delta, visible.length));
    setSearchNavToken((n) => n + 1);
  };
  const handleResetFilters = () => {
    setShown(null);
    setLineFilter(null);
    setHighlightsOnly(false);
    setSelectedSpeaker(null);
    setSearchQuery('');
    setMatchIndex(0);
    setSearchNavToken(0);
  };
  const activeSegmentId = useMemo(() => activeTranscriptSegment(visible, currentTimeSeconds)?.id, [visible, currentTimeSeconds]);
  if (query.isPending) return <TranscriptSkeleton label={tc('loading')} />;
  if (query.error) return <ErrorText>{errorMessage(query.error)}</ErrorText>;
  if (!transcript || transcript.segments.length === 0) {
    // Only the recorder is told there is none; to another reader a meeting with nothing shared simply shows no transcript.
    return transcript?.isRecorder ? (
      <div className="meetings-transcript-root space-y-3">
        <VyTranscribe key={`vy-transcribe-${meetingId}-${redactedEpoch}`} meetingId={meetingId} hasDraft={false} />
        <Empty title={t('emptyRecorder')} />
        <TranscriptAttach meetingId={meetingId} />
      </div>
    ) : null;
  }
  const draft = transcript.stage === 'draft';
  // Lines a meeting platform wrote (C2, #3174): said in words, with the platform's name, that they are not Ludy's (#3922: and that they may be cut at the limit of a draft).
  const platform = platformTranscript(transcript.segments);
  return (
    <div className="meetings-transcript-root space-y-3">
      {transcript.isRecorder && <VyTranscribe key={`vy-transcribe-${meetingId}-${redactedEpoch}`} meetingId={meetingId} hasDraft={draft} />}
      <TranscriptTranslationPanel key={`tt-${meetingId}-${redactedEpoch}`} meetingId={meetingId} target={target} onTarget={handleTargetChange} />
      <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{draft ? t('draftTitle') : t('title')}</CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{draft ? t('draftNote') : t('publishedNote')}</CardDescription>
        {transcript.isRecorder && draft && (
          <RedactionNudge
            count={redactCandidatesQuery.data?.candidates.length ?? 0}
            truncated={redactCandidatesQuery.data?.truncated ?? false}
            candidates={redactCandidatesQuery.data?.candidates}
            onOpen={() => {
              if (redaction) redaction.onOpen();
              else setLocalRedactOpen(true);
            }}
            testId="transcript-redaction-nudge"
            lastRedacted={redaction ? redaction.lastRedacted : localLastRedacted}
            showDone={redaction ? redaction.showDone : localLastRedacted !== null}
            doneRef={redaction ? redaction.doneRef : localDoneRef}
          />
        )}
        {!redaction && transcript.isRecorder && draft && (
          <DraftRedactionDialog
            meetingId={meetingId}
            open={localRedactOpen}
            onOpenChange={setLocalRedactOpen}
            enabled={redactEnabled}
            sources={{ segments: transcript.segments }}
            onRedacted={(result) => {
              setLocalLastRedacted(result);
              setLocalRedactedEpoch((n) => n + 1);
            }}
            doneRef={localDoneRef}
          />
        )}
        <TranscriptExport meetingId={meetingId} />
        <MarkError error={marks.error} />
        {platform && platform.platform === 'file' && (
          <p className="text-xs text-muted-foreground" data-testid="transcript-platform">
            {t('fileSource')}
          </p>
        )}
        {platform && platform.platform !== 'file' && (
          <p className="text-xs text-muted-foreground" data-testid="transcript-platform">
            {t('platformSource', { platform: tp(`provider.${platform.platform}`) })}
          </p>
        )}
        {platform && platform.platform !== 'file' && (platformCut || platform.cut) && (
          <p className="text-xs text-muted-foreground" data-testid="transcript-cut">
            {platformCut ? t('platformCutKnown', { platform: tp(`provider.${platform.platform}`) }) : t('platformCut', { platform: tp(`provider.${platform.platform}`), max: TRANSCRIPT_SEGMENTS_MAX })}
          </p>
        )}
      </CardHeader>
      <CardContent>
        <div className="mb-3 space-y-2" data-testid="transcript-search-controls">
          <div className="flex flex-wrap items-center gap-2" role="search" aria-label={t('search.region')}>
            <div className="min-w-44 flex-1">
              <Input
                ref={searchInputRef}
                id={searchInputId}
                type="search"
                maxLength={200}
                value={searchQuery}
                aria-label={t('search.label')}
                placeholder={t('search.placeholder')}
                className="h-9 text-sm max-md:min-h-11"
                data-testid="transcript-search-input"
                onChange={(e) => {
                  setShown(null);
                  setSearchQuery(e.target.value);
                  setMatchIndex(0);
                  setSearchNavToken(0);
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Escape' && searchQuery !== '') {
                    e.preventDefault();
                    setSearchQuery('');
                    setMatchIndex(0);
                    setSearchNavToken(0);
                  } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && hasSearch && visible.length > 0) {
                    e.preventDefault();
                    stepMatch(e.shiftKey ? -1 : 1);
                  }
                }}
              />
            </div>
            <span
              className="font-mono text-xs text-muted-foreground tabular-nums empty:hidden"
              role="status"
              aria-live="polite"
              data-testid="transcript-search-count"
            >
              {hasSearch
                ? visible.length === 0
                  ? t('search.noMatches')
                  : t('search.matchCount', { current: String(clampedMatchIndex + 1), total: String(visible.length) })
                : null}
            </span>
            {hasSearch && (
              <div className="flex items-center gap-1" role="group" aria-label={t('search.navGroup')}>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={visible.length === 0}
                  aria-label={t('search.prevAria')}
                  data-testid="transcript-search-prev"
                  onClick={() => stepMatch(-1)}
                >
                  {t('search.prev')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={visible.length === 0}
                  aria-label={t('search.nextAria')}
                  data-testid="transcript-search-next"
                  onClick={() => stepMatch(1)}
                >
                  {t('search.next')}
                </Button>
              </div>
            )}
            {searchQuery !== '' && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-md:min-h-11"
                aria-label={t('search.clearAria')}
                data-testid="transcript-search-clear"
                onClick={() => {
                  setSearchQuery('');
                  setMatchIndex(0);
                  setSearchNavToken(0);
                  searchInputRef.current?.focus();
                }}
              >
                {t('search.clear')}
              </Button>
            )}
          </div>
        </div>
        <div role="group" aria-label={t('filters.label')} className="mb-2 flex flex-wrap items-center gap-2" data-testid="transcript-filters">
          {LINE_FILTERS.map((filter) => (
            <Button
              key={filter}
              size="sm"
              className="max-md:min-h-11"
              variant={lineFilter === filter ? 'default' : 'outline'}
              aria-pressed={lineFilter === filter}
              data-testid={`transcript-filter-${filter}`}
              onClick={() => {
                setShown(null);
                setLineFilter(lineFilter === filter ? null : filter);
                setMatchIndex(0);
                setSearchNavToken(0);
              }}
            >
              {t(`filters.${filter}`, { count: String(counts[filter]) })}
            </Button>
          ))}
          {marks.highlights.length > 0 && (
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              variant={effectiveHighlightsOnly ? 'default' : 'outline'}
              aria-pressed={effectiveHighlightsOnly}
              data-testid="transcript-filter-highlights"
              onClick={() => {
                setShown(null);
                setHighlightsOnly((prev) => !prev);
                setMatchIndex(0);
                setSearchNavToken(0);
              }}
            >
              {t('filters.highlights', { count: String(highlightedLineCount) })}
            </Button>
          )}
        </div>
        {speakers.length >= 2 && (
          <div
            role="group"
            aria-label={t('speakerFilters.label')}
            className="mb-2 flex flex-wrap items-center gap-1.5"
            data-testid="transcript-speaker-filters"
          >
            <Button
              type="button"
              size="sm"
              variant={effectiveSpeaker === null ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveSpeaker === null}
              data-testid="transcript-speaker-filter-all"
              onClick={() => {
                setShown(null);
                setSelectedSpeaker(null);
                setMatchIndex(0);
                setSearchNavToken(0);
              }}
            >
              {t('speakerFilters.all', { count: String(transcript.segments.length) })}
            </Button>
            {speakers.map((speaker) => {
              const pressed = effectiveSpeaker === speaker.label;
              return (
                <Button
                  key={speaker.label}
                  type="button"
                  size="sm"
                  variant={pressed ? 'default' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={pressed}
                  data-testid="transcript-speaker-filter"
                  onClick={() => {
                    setShown(null);
                    setSelectedSpeaker(pressed ? null : speaker.label);
                    setMatchIndex(0);
                    setSearchNavToken(0);
                  }}
                >
                  {t('speakers.lineCount', { label: speaker.label, count: String(speaker.count) })}
                </Button>
              );
            })}
          </div>
        )}
        {/* Always in the page, so a screen reader announces the text when it changes. */}
        <p className="mb-1 text-xs text-muted-foreground empty:hidden" role="status" data-testid="transcript-filter-note">
          {lineFilter
            ? visible.length === 0
              ? effectiveSpeaker !== null || hasSearch || effectiveHighlightsOnly
                ? t('search.emptyFiltered')
                : t('filters.none')
              : t('filters.note', { count: visible.length })
            : isFiltered
              ? visible.length === 0
                ? t('search.emptyFiltered')
                : effectiveHighlightsOnly && !hasSearch
                  ? t('filters.highlightsShowing', { count: visible.length })
                  : effectiveSpeaker !== null && !hasSearch
                    ? t('speakerFilters.showing', { speaker: effectiveSpeaker, count: visible.length })
                    : null
              : null}
        </p>
        {isFiltered && visible.length === 0 && (
          <div className="mb-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              data-testid="transcript-filters-reset"
              onClick={handleResetFilters}
            >
              {t('search.resetFilters')}
            </Button>
          </div>
        )}
        <p className="sr-only" role="status" aria-live="polite" data-testid="transcript-copy-status">
          {copyStatusText ?? ''}
        </p>
        {transcript.isRecorder && draft && <SpeakerMergeBar key={meetingId} meetingId={meetingId} segments={transcript.segments} />}
        {transcript.isRecorder && draft && fix && (
          <div className="mb-2">
            <WordFixOffer key={`${meetingId}:${fix.from}>${fix.to}`} meetingId={meetingId} from={fix.from} to={fix.to} segments={transcript.segments} onClose={() => setFixState(null)} />
          </div>
        )}
        <p className="mb-1 text-xs text-muted-foreground empty:hidden" role="status" data-testid="transcript-merge-status">
          {mergeStatus}
        </p>
        <ul className="meetings-transcript-list divide-y">
          {visible.map((segment, index) => {
            // Only a published line can be marked: the readers read published lines, and a mark on the recorder's draft would tell them where it is.
            const markable = segment.stage === 'published';
            const markCovered = markable && marks.highlights.some((h) => covers(h, segment.startSeconds));
            const markPressed = markable && ownSingleAt(marks.highlights, segment.startSeconds) !== undefined;
            const translationPart = translated.parts.get(segment.id);
            const prev = !isFiltered && index > 0 ? visible[index - 1] : undefined;
            const isActive = segment.id === activeSegmentId;
            return (
              <TranscriptLine
                key={`${meetingId}:${segment.id}`}
                segment={segment}
                editable={transcript.isRecorder}
                focused={segment.id === focusedId}
                focusToken={shown?.id === segment.id ? shown.token : focusSecond?.token}
                searchQuery={activeSearchQuery}
                searchMatchActive={segment.id === activeSearchMatchId}
                searchNavToken={segment.id === activeSearchMatchId ? searchNavToken : undefined}
                copied={copiedSegmentId === segment.id}
                onCopyQuote={handleCopyQuote}
                active={isActive}
                autoFollow={isActive && autoFollow}
                markable={markable}
                markCovered={markCovered}
                markPressed={markPressed}
                markBusy={marks.busy}
                onMarkClick={handleMarkClick}
                onShow={isFiltered ? handleShowInContext : undefined}
                onSeek={onSeek ? handleSeek : undefined}
                onSave={handleSaveLine}
                previousSegmentId={prev?.id}
                previousSpeakerLabel={prev?.speakerLabel}
                mergingUp={mergingSegmentId === segment.id}
                onMergeUp={transcript.isRecorder && draft ? handleMergeUp : undefined}
                translationPart={translationPart}
                translationTo={translationPart ? translated.to : undefined}
                labels={rowLabels}
                t={t}
                th={th}
              />
            );
          })}
        </ul>
      </CardContent>
    </Card>
    </div>
  );
}
