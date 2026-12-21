// SPDX-License-Identifier: AGPL-3.0-only
// Code-assisted draft PII review dialog and quiet pre-publish nudge (#4001 Slice 3, D1-D7):
// deterministic detection only (works with AI off), recorder-only, never blocks publish,
// zero original text kept on confirm, and drops the recorder's private Vy results and draft translations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import {
  REDACTION_CANDIDATES_MAX,
  REDACTION_SELECTIONS_MAX,
  type ActionItemView,
  type Chapter,
  type MeetingResults,
  type RedactionCandidate,
  type RedactionKind,
  type RedactionSelection,
  type RedactionSurface,
  type TranscriptRedactCandidates,
  type TranscriptRedacted,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { ErrorText, Notice } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  clearFilteredRedactionKeys,
  countRedactionKinds,
  countRedactionSurfaceBuckets,
  filterRedactionItems,
  selectFilteredRedactionKeys,
  type RedactionSurfaceBucket,
} from '../lib/meeting-cleanup-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

// Sensitive read that records an audit row: avoid refetching on window focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const EMPTY_CANDIDATES: readonly RedactionCandidate[] = [];

const SURFACE_ORDER: readonly RedactionSurface[] = [
  'meeting.title',
  'transcript_segment.text',
  'transcript_segment.speaker_label',
  'meeting_result.summary',
  'meeting_result.decision',
  'action_item.title',
  'action_item.who_drafted',
  'action_item.when_drafted',
  'meeting_chapter.title',
  'meeting.place',
  'meeting_note.body',
  'meeting_label.label',
];

const SURFACE_KEYS = {
  'meeting.title': 'meetingTitle',
  'transcript_segment.text': 'transcriptText',
  'transcript_segment.speaker_label': 'transcriptSpeaker',
  'meeting_result.summary': 'resultSummary',
  'meeting_result.decision': 'resultDecision',
  'action_item.title': 'actionTitle',
  'action_item.who_drafted': 'actionWho',
  'action_item.when_drafted': 'actionWhen',
  'meeting_chapter.title': 'chapterTitle',
  'meeting.place': 'meetingPlace',
  'meeting_note.body': 'roughNotes',
  'meeting_label.label': 'meetingLabel',
} as const satisfies Record<RedactionSurface, string>;

const RELOADABLE_ERROR_CODES = new Set([
  'REDACTION_STALE',
  'REDACTION_SPAN_MISMATCH',
  'REDACTION_DUPLICATE_SELECTION',
  'REDACTION_PUBLISHED_IMMUTABLE',
]);

export interface RedactionSurfaceSources {
  meetingTitle?: string | undefined;
  // The place the recorder set (#6039). The rough notes and the labels have no source here: their candidates show the match and its mark alone.
  place?: string | null | undefined;
  segments?: readonly TranscriptSegment[] | undefined;
  draftResult?: MeetingResults['draft'] | undefined;
  items?: readonly ActionItemView[] | undefined;
  draftChapters?: readonly Chapter[] | undefined;
}

export interface RedactionExcerpt {
  before: string;
  match: string;
  after: string;
}

export function candidateKey(c: Pick<RedactionCandidate, 'surface' | 'targetId' | 'decisionIndex' | 'startPos'>): string {
  return `${c.surface}:${c.targetId}:${c.decisionIndex ?? ''}:${c.startPos}`;
}

function candidateSelectionToken(c: Pick<RedactionCandidate, 'surface' | 'targetId' | 'decisionIndex' | 'startPos' | 'version'>): string {
  return `${candidateKey(c)}@${c.version}`;
}

export function formatCandidateCount(count: number, truncated: boolean): string {
  return truncated ? `${count}+` : String(count);
}

export function formatRedactionTimestamp(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/**
 * Text of the recorder's own that the review scans and that is not a published row (#6039): the place, the rough notes and the meeting's labels. Any of them keeps the review open on a meeting that is
 * fully published, because an old label (saved under the earlier digit rule) or a note can still hold a number that every reader, or the next minutes-from-notes run, reads back.
 */
export function hasRedactableOwnText(input: {
  place?: string | null | undefined;
  labels?: readonly unknown[] | null | undefined;
  notesBody?: string | null | undefined;
}): boolean {
  return Boolean(input.place) || (input.labels?.length ?? 0) > 0 || (input.notesBody ?? '').trim().length > 0;
}

// Whether the meeting holds an action item that is still a draft, whatever its status (#7523): an item the recorder accepted in the draft is scanned by the server like a suggested one (#6071) and is published
// with the rest (#7522), so a draft that holds only accepted items still has something to review.
export function hasDraftActionItem(items: ReadonlyArray<{ stage: string }> | null | undefined): boolean {
  return (items ?? []).some((item) => item.stage === 'draft');
}

export function canQueryRedactCandidates(input: {
  isRecorder: boolean;
  hasAnyPublished: boolean;
  hasAnyDraftSurface: boolean;
}): boolean {
  return input.isRecorder && (!input.hasAnyPublished || input.hasAnyDraftSurface);
}

export function isRedactionReloadableError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && RELOADABLE_ERROR_CODES.has(code);
}

export function defaultSelectedKeys(candidates: readonly RedactionCandidate[]): Set<string> {
  return new Set(candidates.slice(0, REDACTION_SELECTIONS_MAX).map(candidateKey));
}

export function syncSelectedKeys(
  candidates: readonly RedactionCandidate[],
  previousSelected: ReadonlySet<string>,
  previousTokens: ReadonlyMap<string, string>,
): { selected: Set<string>; tokens: Map<string, string> } {
  const selected = new Set<string>();
  const tokens = new Map<string, string>();
  const pendingNewKeys: string[] = [];

  for (const candidate of candidates) {
    const key = candidateKey(candidate);
    const token = candidateSelectionToken(candidate);
    tokens.set(key, token);
    if (previousTokens.get(key) === token) {
      if (previousSelected.has(key) && selected.size < REDACTION_SELECTIONS_MAX) {
        selected.add(key);
      }
    } else {
      pendingNewKeys.push(key);
    }
  }

  for (const key of pendingNewKeys) {
    if (selected.size >= REDACTION_SELECTIONS_MAX) break;
    selected.add(key);
  }

  return { selected, tokens };
}

export function toggleCandidateSelection(selected: ReadonlySet<string>, key: string, checked: boolean): Set<string> {
  const next = new Set(selected);
  if (checked) {
    if (next.size < REDACTION_SELECTIONS_MAX) next.add(key);
  } else {
    next.delete(key);
  }
  return next;
}

export function toRedactionSelections(
  candidates: readonly RedactionCandidate[],
  selected: ReadonlySet<string>,
): RedactionSelection[] {
  return candidates
    .filter((c) => selected.has(candidateKey(c)))
    .slice(0, REDACTION_SELECTIONS_MAX)
    .map((c) => ({
      surface: c.surface,
      targetId: c.targetId,
      decisionIndex: c.decisionIndex,
      kind: c.kind,
      startPos: c.startPos,
      version: c.version,
    }));
}

export function resolveRedactionSubmitItems(
  candidates: readonly RedactionCandidate[],
  selected: ReadonlySet<string>,
): RedactionSelection[] | null {
  if (selected.size === 0) return null;
  const items = toRedactionSelections(candidates, selected);
  return items.length > 0 ? items : null;
}

interface CandidateSourceLookup {
  meetingTitle: string | undefined;
  place: string | null | undefined;
  draftResult: MeetingResults['draft'] | undefined;
  getSegment: (id: string) => TranscriptSegment | undefined;
  getItem: (id: string) => ActionItemView | undefined;
  getChapter: (id: string) => Chapter | undefined;
}

function resolveFromLookup(
  candidate: RedactionCandidate,
  lookup: CandidateSourceLookup,
): { text?: string; speaker?: string } {
  switch (candidate.surface) {
    case 'meeting.title':
      return lookup.meetingTitle !== undefined ? { text: lookup.meetingTitle } : {};
    case 'meeting.place':
      return lookup.place ? { text: lookup.place } : {};
    case 'meeting_note.body':
    case 'meeting_label.label':
      return {};
    case 'transcript_segment.text': {
      const seg = lookup.getSegment(candidate.targetId);
      return seg ? { text: seg.text, speaker: seg.speakerLabel } : {};
    }
    case 'transcript_segment.speaker_label': {
      const seg = lookup.getSegment(candidate.targetId);
      return seg ? { text: seg.speakerLabel } : {};
    }
    case 'meeting_result.summary':
      return lookup.draftResult && lookup.draftResult.id === candidate.targetId ? { text: lookup.draftResult.summary } : {};
    case 'meeting_result.decision': {
      if (!lookup.draftResult || lookup.draftResult.id !== candidate.targetId || candidate.decisionIndex === null) return {};
      const decision = lookup.draftResult.decisions[candidate.decisionIndex];
      return decision !== undefined ? { text: decision } : {};
    }
    case 'action_item.title': {
      const item = lookup.getItem(candidate.targetId);
      if (!item) return {};
      return item.who ? { text: item.title, speaker: item.who } : { text: item.title };
    }
    case 'action_item.who_drafted': {
      const item = lookup.getItem(candidate.targetId);
      return item ? { text: item.who } : {};
    }
    case 'action_item.when_drafted': {
      const item = lookup.getItem(candidate.targetId);
      if (!item) return {};
      return item.who ? { text: item.when, speaker: item.who } : { text: item.when };
    }
    case 'meeting_chapter.title': {
      const chap = lookup.getChapter(candidate.targetId);
      return chap ? { text: chap.title } : {};
    }
  }
}

export function resolveCandidateSource(
  candidate: RedactionCandidate,
  sources: RedactionSurfaceSources,
): { text?: string; speaker?: string } {
  return resolveFromLookup(candidate, {
    meetingTitle: sources.meetingTitle,
    place: sources.place,
    draftResult: sources.draftResult,
    getSegment: (id) => sources.segments?.find((s) => s.id === id),
    getItem: (id) => sources.items?.find((i) => i.id === id),
    getChapter: (id) => sources.draftChapters?.find((c) => c.id === id),
  });
}

function buildExcerptFromChars(
  sourceText: string | undefined,
  startPos: number,
  endPos: number,
  matchText: string,
  radius: number,
  chars: readonly string[] | undefined,
): RedactionExcerpt {
  if (!sourceText || !chars) return { before: '', match: matchText, after: '' };
  const startIdx = startPos - 1;
  const endIdx = endPos - 1;
  if (startIdx >= 0 && endIdx <= chars.length && startIdx < endIdx && chars.slice(startIdx, endIdx).join('') === matchText) {
    const beforeStart = Math.max(0, startIdx - radius);
    const afterEnd = Math.min(chars.length, endIdx + radius);
    const before = `${beforeStart > 0 ? '...' : ''}${chars.slice(beforeStart, startIdx).join('')}`;
    const after = `${chars.slice(endIdx, afterEnd).join('')}${afterEnd < chars.length ? '...' : ''}`;
    return { before, match: matchText, after };
  }
  return { before: '', match: matchText, after: '' };
}

// Builds a bounded context excerpt around a 1-based Unicode code point span returned by ludy_kernel.text_detect.
export function buildCandidateExcerpt(
  sourceText: string | undefined,
  startPos: number,
  endPos: number,
  matchText: string,
  radius = 36,
): RedactionExcerpt {
  return buildExcerptFromChars(
    sourceText,
    startPos,
    endPos,
    matchText,
    radius,
    sourceText ? Array.from(sourceText) : undefined,
  );
}

export function useRedactCandidatesQuery(meetingId: string, enabled: boolean) {
  return useQuery({
    ...orpc.meetings.transcript.redactCandidates.queryOptions({ input: { meetingId } }),
    ...READ_ONCE,
    enabled,
  });
}

export function RedactionNudge({
  count,
  truncated,
  candidates,
  onOpen,
  testId,
  lastRedacted = null,
  showDone = false,
  doneRef,
  slug,
}: {
  count: number;
  truncated: boolean;
  candidates?: readonly RedactionCandidate[] | undefined;
  onOpen: () => void;
  testId: string;
  lastRedacted?: TranscriptRedacted | null;
  showDone?: boolean;
  doneRef?: RefObject<HTMLDivElement | null>;
  // The organization's slug for the links to the tasks the redaction left their titles in (#6090); read from the address when the screen does not pass it.
  slug?: string;
}) {
  const t = useTranslations('meetings.redaction');
  const taskSlug = slug ?? (typeof window === 'undefined' ? undefined : /^(?:\/o)?\/([^/]+)/.exec(window.location?.pathname ?? '')?.[1]);
  const hasDone = Boolean(showDone && lastRedacted);
  const kindCounts = useMemo(
    () => (count > 0 && candidates && candidates.length > 0 ? countRedactionKinds(candidates) : []),
    [count, candidates],
  );
  if (count === 0 && !hasDone) return null;

  return (
    <div className="space-y-2">
      {hasDone && lastRedacted && (
        <div ref={doneRef} tabIndex={-1} className="outline-none" data-testid="redaction-done-status">
          <Notice>
            <div className="space-y-0.5 text-xs">
              <p className="font-medium">{t('doneSummary', { count: lastRedacted.redactedCount })}</p>
              {lastRedacted.droppedVyResults > 0 && <p>{t('doneVy', { count: lastRedacted.droppedVyResults })}</p>}
              {lastRedacted.cancelledVyRuns > 0 && <p>{t('doneVyCancelled', { count: lastRedacted.cancelledVyRuns })}</p>}
              {lastRedacted.droppedTranslations > 0 && <p>{t('doneTranslations', { count: lastRedacted.droppedTranslations })}</p>}
              {lastRedacted.droppedQueuedMails > 0 && <p>{t('doneMails', { count: lastRedacted.droppedQueuedMails })}</p>}
              {lastRedacted.droppedOwnNotes > 0 && <p data-testid="redaction-done-notes">{t('doneNotes', { count: lastRedacted.droppedOwnNotes })}</p>}
              {lastRedacted.tasksKeepTitle > 0 && <p>{t('doneTasks', { count: lastRedacted.tasksKeepTitle })}</p>}
              {taskSlug && lastRedacted.taskIds.length > 0 && (
                <ul className="list-inside list-disc" data-testid="redaction-task-links">
                  {lastRedacted.taskIds.map((id, i) => (
                    <li key={id}>
                      <a href={`/${taskSlug}/tasks/${id}`} target="_blank" rel="noopener noreferrer" className={`text-link underline ${PHONE_TARGET}`}>
                        {t('doneTaskLink', { n: String(i + 1) })}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              {lastRedacted.tasksOpenable > lastRedacted.taskIds.length && <p data-testid="redaction-tasks-more">{t('doneTasksMore', { count: lastRedacted.tasksOpenable - lastRedacted.taskIds.length })}</p>}
              <p className="text-muted-foreground" data-testid="redaction-export-note">{t('doneExport')}</p>
            </div>
          </Notice>
        </div>
      )}
      {count > 0 && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid={testId}>
          <div className="space-y-1">
            <p className="font-medium text-foreground">{t('nudgeTitle', { count: formatCandidateCount(count, truncated) })}</p>
            <p className="text-xs text-muted-foreground">{t('nudgeHint')}</p>
            {kindCounts.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5 tabular-nums" data-testid={`${testId}-kinds`}>
                {kindCounts.map(({ kind, count: kindCount }) => (
                  <Badge key={kind} variant="outline" data-testid={`${testId}-kind-${kind}`}>
                    {t('kindCount', { kind: t(`kinds.${kind}`), count: String(kindCount) })}
                  </Badge>
                ))}
              </div>
            )}
          </div>
          <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={onOpen} data-testid={`${testId}-open`}>
            {t('nudgeButton')}
          </Button>
        </div>
      )}
    </div>
  );
}

interface PreparedCandidate {
  key: string;
  candidate: RedactionCandidate;
  speaker: string | undefined;
  timeText: string | null;
  excerpt: RedactionExcerpt;
  excerptText: string;
  surfaceLabel: string;
  kindLabel: string;
}

const CandidateRow = memo(function CandidateRow({
  entry,
  checked,
  disabled,
  onToggleKey,
}: {
  entry: PreparedCandidate;
  checked: boolean;
  disabled: boolean;
  onToggleKey: (key: string, checked: boolean) => void;
}) {
  const t = useTranslations('meetings.redaction');
  const { key, candidate, speaker, timeText, excerpt } = entry;
  const kindLabel = t(`kinds.${candidate.kind as RedactionKind}`);

  return (
    <li data-testid="redaction-candidate" data-surface={candidate.surface} data-kind={candidate.kind}>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3 text-sm">
        <Checkbox
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onToggleKey(key, next === true)}
          aria-label={t('checkboxLabel', { kind: kindLabel, match: candidate.matchText })}
          className="mt-1 max-md:size-5"
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">{kindLabel}</Badge>
            {candidate.surface === 'meeting_result.decision' && candidate.decisionIndex !== null && (
              <span>{t('decisionLabel', { number: String(candidate.decisionIndex + 1) })}</span>
            )}
            {speaker && timeText !== null ? (
              <span>{t('speakerAt', { speaker, time: timeText })}</span>
            ) : speaker ? (
              <span>{speaker}</span>
            ) : timeText !== null ? (
              <span className="font-mono">{timeText}</span>
            ) : null}
          </div>
          <p className="break-words text-sm leading-relaxed text-foreground" data-testid="redaction-excerpt">
            {excerpt.before && <span className="text-muted-foreground">{excerpt.before}</span>}
            <mark className="rounded bg-warning/20 px-1 font-mono font-medium text-foreground">{excerpt.match}</mark>
            {excerpt.after && <span className="text-muted-foreground">{excerpt.after}</span>}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="redaction-mark">
            {t('markPrefix')}{' '}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">{candidate.mark}</code>
          </p>
        </div>
      </label>
    </li>
  );
});

export function RedactionReviewContent({
  data,
  isLoading,
  queryError,
  sources,
  selectedKeys,
  onToggleKey,
  onSelectAll,
  onClearAll,
  onSelectKeys,
  onClearKeys,
  onRescan,
  onConfirm,
  onCancel,
  onReload,
  isSubmitting,
  submitError,
  rescanPending = false,
}: {
  data: TranscriptRedactCandidates | undefined;
  isLoading: boolean;
  queryError: unknown;
  sources: RedactionSurfaceSources;
  selectedKeys: ReadonlySet<string>;
  onToggleKey: (key: string, checked: boolean) => void;
  onSelectAll: () => void;
  onClearAll: () => void;
  onSelectKeys?: (keys: readonly string[]) => void;
  onClearKeys?: (keys: readonly string[]) => void;
  onRescan: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  onReload: () => void;
  isSubmitting: boolean;
  submitError: unknown;
  rescanPending?: boolean;
}) {
  const t = useTranslations('meetings.redaction');
  const common = useTranslations('common');
  const candidates = data?.candidates ?? EMPTY_CANDIDATES;

  const [trackedMeetingId, setTrackedMeetingId] = useState<string | undefined>(data?.meetingId);
  const [kindFilter, setKindFilter] = useState<RedactionKind | null>(null);
  const [surfaceFilter, setSurfaceFilter] = useState<RedactionSurfaceBucket | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectionStatus, setSelectionStatus] = useState('');
  const composingRef = useRef(false);

  if (data?.meetingId !== undefined && data.meetingId !== trackedMeetingId) {
    setTrackedMeetingId(data.meetingId);
    setKindFilter(null);
    setSurfaceFilter(null);
    setSearchQuery('');
    setSelectionStatus('');
  }

  const kindCounts = useMemo(() => countRedactionKinds(candidates), [candidates]);
  const surfaceCounts = useMemo(() => countRedactionSurfaceBuckets(candidates), [candidates]);
  const effectiveKindFilter = kindFilter !== null && kindCounts.some((k) => k.kind === kindFilter) ? kindFilter : null;
  const effectiveSurfaceFilter = surfaceFilter !== null && surfaceCounts.some((s) => s.bucket === surfaceFilter) ? surfaceFilter : null;
  const hasActiveFilter = effectiveKindFilter !== null || effectiveSurfaceFilter !== null || searchQuery.trim() !== '';

  const { prepared, preparedKeys } = useMemo(() => {
    const segmentsById = new Map((sources.segments ?? []).map((s) => [s.id, s]));
    const itemsById = new Map((sources.items ?? []).map((i) => [i.id, i]));
    const chaptersById = new Map((sources.draftChapters ?? []).map((c) => [c.id, c]));
    const lookup: CandidateSourceLookup = {
      meetingTitle: sources.meetingTitle,
      place: sources.place,
      draftResult: sources.draftResult,
      getSegment: (id) => segmentsById.get(id),
      getItem: (id) => itemsById.get(id),
      getChapter: (id) => chaptersById.get(id),
    };
    const charsCache = new Map<string, readonly string[]>();
    const entries: PreparedCandidate[] = [];
    const keys: string[] = [];

    for (const candidate of candidates) {
      const key = candidateKey(candidate);
      const source = resolveFromLookup(candidate, lookup);
      let chars: readonly string[] | undefined;
      if (source.text) {
        chars = charsCache.get(source.text);
        if (!chars) {
          chars = Array.from(source.text);
          charsCache.set(source.text, chars);
        }
      }
      const excerpt = buildExcerptFromChars(source.text, candidate.startPos, candidate.endPos, candidate.matchText, 36, chars);
      const entry: PreparedCandidate = {
        key,
        candidate,
        speaker: source.speaker,
        timeText: candidate.startSeconds !== null ? formatRedactionTimestamp(candidate.startSeconds) : null,
        excerpt,
        excerptText: `${excerpt.before}${excerpt.match}${excerpt.after}`,
        surfaceLabel: t(`surfaces.${SURFACE_KEYS[candidate.surface]}`),
        kindLabel: t(`kinds.${candidate.kind as RedactionKind}`),
      };
      keys.push(key);
      entries.push(entry);
    }

    return { prepared: entries, preparedKeys: keys };
  }, [candidates, sources.meetingTitle, sources.place, sources.segments, sources.draftResult, sources.items, sources.draftChapters, t]);

  const { visibleItems, grouped, visibleKeys } = useMemo(() => {
    const filtered = filterRedactionItems(prepared, {
      kind: effectiveKindFilter,
      bucket: effectiveSurfaceFilter,
      query: searchQuery,
    });
    const bySurface = new Map<RedactionSurface, PreparedCandidate[]>();
    const keys: string[] = [];
    for (const entry of filtered) {
      keys.push(entry.key);
      const list = bySurface.get(entry.candidate.surface);
      if (list) list.push(entry);
      else bySurface.set(entry.candidate.surface, [entry]);
    }
    const groups = SURFACE_ORDER.flatMap((surface) => {
      const list = bySurface.get(surface);
      return list && list.length > 0 ? [{ surface, items: list }] : [];
    });
    return { visibleItems: filtered, grouped: groups, visibleKeys: keys };
  }, [prepared, effectiveKindFilter, effectiveSurfaceFilter, searchQuery]);

  const selectedCount = useMemo(
    () => preparedKeys.reduce((acc, key) => (selectedKeys.has(key) ? acc + 1 : acc), 0),
    [preparedKeys, selectedKeys],
  );
  const visibleSelectedCount = useMemo(
    () => visibleKeys.reduce((acc, key) => (selectedKeys.has(key) ? acc + 1 : acc), 0),
    [visibleKeys, selectedKeys],
  );

  const resetFilters = () => {
    setKindFilter(null);
    setSurfaceFilter(null);
    setSearchQuery('');
    setSelectionStatus('');
  };

  const handleToggleItem = useCallback(
    (key: string, checked: boolean) => {
      setSelectionStatus('');
      onToggleKey(key, checked);
    },
    [onToggleKey],
  );

  const handleSelectVisible = () => {
    const result = selectFilteredRedactionKeys(selectedKeys, visibleKeys, REDACTION_SELECTIONS_MAX);
    if (onSelectKeys) {
      onSelectKeys(visibleKeys);
    } else if (!hasActiveFilter) {
      onSelectAll();
    } else {
      for (const key of result.selected) {
        if (!selectedKeys.has(key)) onToggleKey(key, true);
      }
    }
    if (result.skippedForCap > 0) {
      setSelectionStatus(t('capReached', { max: String(REDACTION_SELECTIONS_MAX), skipped: String(result.skippedForCap) }));
    } else if (result.hitCap) {
      setSelectionStatus(t('capAtMax', { max: String(REDACTION_SELECTIONS_MAX) }));
    } else if (hasActiveFilter) {
      setSelectionStatus(t('selectedFilteredStatus', { visible: String(visibleKeys.length), count: String(result.selected.size) }));
    } else {
      setSelectionStatus('');
    }
  };

  const handleClearVisible = () => {
    const result = clearFilteredRedactionKeys(selectedKeys, visibleKeys);
    if (onClearKeys) {
      onClearKeys(visibleKeys);
    } else if (!hasActiveFilter) {
      onClearAll();
    } else {
      for (const key of visibleKeys) {
        if (selectedKeys.has(key)) onToggleKey(key, false);
      }
    }
    if (hasActiveFilter && result.removed > 0) {
      setSelectionStatus(t('clearedFilteredStatus', { count: String(result.removed) }));
    } else {
      setSelectionStatus('');
    }
  };

  const activeError = submitError ?? queryError;
  const showReload = Boolean(queryError) || isRedactionReloadableError(submitError);

  return (
    <div className="space-y-4">
      {kindCounts.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 tabular-nums" data-testid="redaction-kind-breakdown">
          {kindCounts.map(({ kind, count: kindCount }) => (
            <Badge key={kind} variant="secondary" data-testid={`redaction-kind-count-${kind}`}>
              {t('kindCount', { kind: t(`kinds.${kind}`), count: String(kindCount) })}
            </Badge>
          ))}
        </div>
      )}

      <div className="space-y-1.5 rounded-lg border border-border bg-muted/50 p-3 text-xs text-muted-foreground" data-testid="redaction-disclosures">
        <p className="font-medium text-foreground">{t('disclosuresTitle')}</p>
        <ul className="list-disc space-y-1 pl-4">
          <li>{t('disclosureNoUndo')}</li>
          <li>{t('disclosureDropsCopies')}</li>
          <li data-testid="redaction-disclosure-notes">{t('disclosureDropsNotes')}</li>
          <li>{t('disclosureMedia')}</li>
          <li>{t('disclosureCodeOnly')}</li>
          <li>{t('disclosureNotScanned')}</li>
        </ul>
      </div>

      {data?.titleEditable === false && (
        <p className="text-xs text-muted-foreground" data-testid="redaction-title-locked">
          {t('titleLockedNotice')}
        </p>
      )}
      {data?.truncated && (
        <p className="text-xs text-muted-foreground" data-testid="redaction-truncated">
          {t('truncatedNotice', { max: String(REDACTION_CANDIDATES_MAX) })}
        </p>
      )}
      {candidates.length > REDACTION_SELECTIONS_MAX && (
        <p className="text-xs text-muted-foreground" data-testid="redaction-batch-cap">
          {t('batchCapNotice', { max: String(REDACTION_SELECTIONS_MAX) })}
        </p>
      )}

      {isLoading && !data ? (
        <p role="status" className="text-xs text-muted-foreground">
          {common('loading')}
        </p>
      ) : null}

      {candidates.length > 0 && (
        <div className="space-y-2" data-testid="redaction-filters">
          {kindCounts.length > 0 && (
            <div role="group" aria-label={t('filterKindsLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="redaction-kind-filters">
              <Button
                type="button"
                size="sm"
                variant={effectiveKindFilter === null ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={effectiveKindFilter === null}
                onClick={() => {
                  setKindFilter(null);
                  setSelectionStatus('');
                }}
                data-testid="redaction-kind-filter-all"
              >
                {t('filterAll', { count: String(candidates.length) })}
              </Button>
              {kindCounts.map(({ kind, count: kindCount }) => {
                const pressed = effectiveKindFilter === kind;
                return (
                  <Button
                    key={kind}
                    type="button"
                    size="sm"
                    variant={pressed ? 'default' : 'outline'}
                    className={PHONE_TARGET}
                    aria-pressed={pressed}
                    onClick={() => {
                      setKindFilter((cur) => (cur === kind ? null : kind));
                      setSelectionStatus('');
                    }}
                    data-testid={`redaction-kind-filter-${kind}`}
                  >
                    {t('filterItem', { label: t(`kinds.${kind}`), count: String(kindCount) })}
                  </Button>
                );
              })}
            </div>
          )}

          {surfaceCounts.length > 0 && (
            <div role="group" aria-label={t('filterSurfacesLabel')} className="flex flex-wrap items-center gap-1.5" data-testid="redaction-surface-filters">
              <Button
                type="button"
                size="sm"
                variant={effectiveSurfaceFilter === null ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={effectiveSurfaceFilter === null}
                onClick={() => {
                  setSurfaceFilter(null);
                  setSelectionStatus('');
                }}
                data-testid="redaction-surface-filter-all"
              >
                {t('filterAll', { count: String(candidates.length) })}
              </Button>
              {surfaceCounts.map(({ bucket, count: bucketCount }) => {
                const pressed = effectiveSurfaceFilter === bucket;
                return (
                  <Button
                    key={bucket}
                    type="button"
                    size="sm"
                    variant={pressed ? 'default' : 'outline'}
                    className={PHONE_TARGET}
                    aria-pressed={pressed}
                    onClick={() => {
                      setSurfaceFilter((cur) => (cur === bucket ? null : bucket));
                      setSelectionStatus('');
                    }}
                    data-testid={`redaction-surface-filter-${bucket}`}
                  >
                    {t('filterItem', { label: t(`surfaceBuckets.${bucket}`), count: String(bucketCount) })}
                  </Button>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              type="search"
              aria-label={t('searchLabel')}
              placeholder={t('searchPlaceholder')}
              value={searchQuery}
              maxLength={200}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSelectionStatus('');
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
                const isComposing = composingRef.current || isImeComposing(e);
                if (e.key === 'Escape' && !isComposing && searchQuery !== '') {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery('');
                  setSelectionStatus('');
                }
              }}
              className="h-8 w-full max-w-sm max-md:min-h-11"
              data-testid="redaction-search"
            />
            {searchQuery !== '' && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => {
                  setSearchQuery('');
                  setSelectionStatus('');
                }}
                data-testid="redaction-search-clear"
              >
                {t('searchClear')}
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="space-y-1.5 border-y border-border py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
            <span data-testid="redaction-selected-count">
              {t('selectedCount', { selected: String(selectedCount), total: String(candidates.length) })}
            </span>
            {hasActiveFilter && (
              <span data-testid="redaction-filtered-count">
                {t('filteredCount', { visible: String(visibleItems.length), total: String(candidates.length) })}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              disabled={isSubmitting || visibleKeys.length === 0 || visibleSelectedCount === visibleKeys.length}
              onClick={handleSelectVisible}
              data-testid="redaction-select-all"
            >
              {hasActiveFilter ? t('selectVisible') : t('selectAll')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              disabled={isSubmitting || visibleSelectedCount === 0}
              onClick={handleClearVisible}
              data-testid="redaction-clear-all"
            >
              {hasActiveFilter ? t('clearVisible') : t('clearAll')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={rescanPending}
              disabled={isSubmitting}
              onClick={onRescan}
              data-testid="redaction-rescan"
            >
              {t('rescan')}
            </Button>
          </div>
        </div>
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="redaction-selection-status">
          {selectionStatus}
        </p>
      </div>

      {!isLoading && candidates.length === 0 && !activeError ? (
        <p className="py-4 text-center text-sm text-muted-foreground" data-testid="redaction-empty">
          {t('empty')}
        </p>
      ) : null}

      {!isLoading && candidates.length > 0 && visibleItems.length === 0 && !activeError ? (
        <div className="flex flex-wrap items-center justify-center gap-2 py-4 text-sm text-muted-foreground" data-testid="redaction-filter-empty">
          <span>{t('filterEmpty')}</span>
          <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={resetFilters} data-testid="redaction-filter-reset">
            {t('filterReset')}
          </Button>
        </div>
      ) : null}

      {grouped.length > 0 && (
        <div className="space-y-4">
          {grouped.map(({ surface, items }) => (
            <section key={surface} className="space-y-2" data-testid={`redaction-group-${surface}`}>
              <h3 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <span>{t(`surfaces.${SURFACE_KEYS[surface]}`)}</span>
                <Badge variant="secondary">{items.length}</Badge>
              </h3>
              <ul className="space-y-2">
                {items.map((entry) => {
                  const checked = selectedKeys.has(entry.key);
                  const disabled = isSubmitting || (!checked && selectedCount >= REDACTION_SELECTIONS_MAX);
                  return (
                    <CandidateRow
                      key={entry.key}
                      entry={entry}
                      checked={checked}
                      disabled={disabled}
                      onToggleKey={handleToggleItem}
                    />
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}

      {activeError ? (
        <div className="space-y-2" data-testid="redaction-error">
          <ErrorText>{errorMessage(activeError)}</ErrorText>
          {showReload && (
            <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} loading={rescanPending} disabled={isSubmitting} onClick={onReload} data-testid="redaction-reload">
              {t('reloadPrompt')}
            </Button>
          )}
        </div>
      ) : null}

      <DialogFooter className="border-t border-border pt-3">
        <Button type="button" variant="outline" className={PHONE_TARGET} disabled={isSubmitting} onClick={onCancel} data-testid="redaction-cancel">
          {common('cancel')}
        </Button>
        <Button
          type="button"
          variant="destructive"
          className={PHONE_TARGET}
          loading={isSubmitting}
          disabled={isSubmitting || selectedCount === 0}
          onClick={onConfirm}
          data-testid="redaction-confirm"
        >
          {t('confirm', { count: String(selectedCount) })}
        </Button>
      </DialogFooter>
    </div>
  );
}

interface RedactMutationVars {
  meetingId: string;
  items: RedactionSelection[];
  seq: number;
}

// Explicit per-meeting invalidation for the audited candidate scan and its source surfaces.
function invalidateRedactionScanQueries(targetMeetingId: string) {
  const input = { meetingId: targetMeetingId };
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) }),
    queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input }) }),
    queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input }) }),
    queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input }) }),
    queryClient.invalidateQueries({ queryKey: orpc.meetings.results.chaptersGet.key({ input }) }),
    queryClient.invalidateQueries({ queryKey: orpc.meetings.results.notesGet.key({ input }) }),
    queryClient.invalidateQueries({ queryKey: orpc.meetings.label.list.key({ input }) }),
  ]);
}

// Per-meeting invalidation after redaction succeeds: awaits core scan/surface invalidations and triggers derived, target-scoped ask, and list/search refreshes without blocking dialog close.
function invalidateRedactedMeetingQueries(targetMeetingId: string) {
  const input = { meetingId: targetMeetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.get.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.source.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.transcriptGet.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.transcriptStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.summaryStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.chaptersStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.speakerGuessStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.speakerSuggestions.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.enhancePreview.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.notesMinutes.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.followup.draft.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.followup.noteStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.liveStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.tracker.hits.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.wordMatches.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.wordLookalikesStatus.key({ input }) });
  void queryClient.invalidateQueries({
    queryKey: orpc.meetings.ask.lines.key(),
    predicate: (query) => {
      const opts = query.queryKey[1];
      if (opts && typeof opts === 'object' && 'input' in opts) {
        const qInput = (opts as { input?: { meetingId?: unknown } }).input;
        if (typeof qInput?.meetingId === 'string') return qInput.meetingId === targetMeetingId;
      }
      return true;
    },
  });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.highlight.list.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.label.suggestStatus.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.shareCheck.status.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.search.key() });
  return invalidateRedactionScanQueries(targetMeetingId);
}

export function DraftRedactionDialog({
  meetingId,
  open,
  onOpenChange,
  sources,
  enabled,
  onRedacted,
  doneRef,
}: {
  meetingId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sources: RedactionSurfaceSources;
  enabled: boolean;
  onRedacted: (result: TranscriptRedacted) => void;
  doneRef?: RefObject<HTMLDivElement | null>;
}) {
  const t = useTranslations('meetings.redaction');
  const common = useTranslations('common');
  const candidatesQuery = useRedactCandidatesQuery(meetingId, enabled || open);

  const [selection, setSelection] = useState<{ selected: Set<string>; tokens: Map<string, string> }>(() => ({
    selected: new Set(),
    tokens: new Map(),
  }));
  const [filterResetEpoch, setFilterResetEpoch] = useState(0);
  const [activeSeq, setActiveSeq] = useState(0);
  const [inFlightByMeeting, setInFlightByMeeting] = useState<Record<string, number>>({});
  const [submitErrorState, setSubmitErrorState] = useState<{ meetingId: string; seq: number; error: unknown } | null>(null);
  const confirmedCloseRef = useRef(false);
  const prevMeetingIdRef = useRef(meetingId);
  const mountedRef = useRef(false);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const openRef = useRef(open);
  openRef.current = open;
  const onRedactedRef = useRef(onRedacted);
  onRedactedRef.current = onRedacted;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const nextSeqRef = useRef(0);
  const activeSeqRef = useRef(0);
  const inFlightByMeetingRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeData = candidatesQuery.data?.meetingId === meetingId ? candidatesQuery.data : undefined;
  const candidates = activeData?.candidates ?? EMPTY_CANDIDATES;
  const candidateFingerprint = useMemo(
    () => candidates.map(candidateSelectionToken).join('|'),
    [candidates],
  );

  const redactMutation = useMutation({
    mutationFn: ({ meetingId: targetMeetingId, items }: RedactMutationVars) =>
      orpc.meetings.transcript.redact.call({
        meetingId: targetMeetingId,
        confirmed: true,
        items,
      }),
    onSuccess: async (result, vars) => {
      await invalidateRedactedMeetingQueries(vars.meetingId);
      if (
        !mountedRef.current ||
        activeMeetingIdRef.current !== vars.meetingId ||
        activeSeqRef.current !== vars.seq
      ) {
        return;
      }
      onRedactedRef.current(result);
      if (openRef.current) {
        confirmedCloseRef.current = true;
        onOpenChangeRef.current(false);
      }
    },
    onError: (error, vars) => {
      if (
        !mountedRef.current ||
        !openRef.current ||
        activeMeetingIdRef.current !== vars.meetingId ||
        activeSeqRef.current !== vars.seq
      ) {
        return;
      }
      setSubmitErrorState({ meetingId: vars.meetingId, seq: vars.seq, error });
    },
    onSettled: (_data, _error, vars) => {
      if (inFlightByMeetingRef.current.get(vars.meetingId) === vars.seq) {
        inFlightByMeetingRef.current.delete(vars.meetingId);
      }
      if (mountedRef.current) {
        setInFlightByMeeting((cur) => {
          if (cur[vars.meetingId] !== vars.seq) return cur;
          const next = { ...cur };
          delete next[vars.meetingId];
          return next;
        });
      }
    },
  });

  const resetMutationState = useCallback((targetMeetingId: string) => {
    confirmedCloseRef.current = false;
    setSubmitErrorState(null);
    const pendingSeq = inFlightByMeetingRef.current.get(targetMeetingId);
    if (pendingSeq !== undefined) {
      activeSeqRef.current = pendingSeq;
      setActiveSeq(pendingSeq);
      return;
    }
    const nextSeq = nextSeqRef.current + 1;
    nextSeqRef.current = nextSeq;
    activeSeqRef.current = nextSeq;
    setActiveSeq(nextSeq);
    redactMutation.reset();
  }, [redactMutation.reset]);

  // Initialize cleanly on open or meeting switch, and sync user toggles purely when candidates refetch (React StrictMode-safe).
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const meetingChanged = prevMeetingIdRef.current !== meetingId;
    if (meetingChanged) {
      prevMeetingIdRef.current = meetingId;
    }
    if (!open) {
      wasOpenRef.current = false;
      if (meetingChanged) {
        resetMutationState(meetingId);
        setFilterResetEpoch((n) => n + 1);
        setSelection({ selected: new Set(), tokens: new Map() });
      }
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (justOpened || meetingChanged) {
      resetMutationState(meetingId);
      setFilterResetEpoch((n) => n + 1);
      setSelection(syncSelectedKeys(candidates, new Set(), new Map()));
      void candidatesQuery.refetch({ cancelRefetch: false });
      return;
    }
    setSelection((prev) => syncSelectedKeys(candidates, prev.selected, prev.tokens));
  }, [open, meetingId, candidateFingerprint, candidatesQuery.dataUpdatedAt, resetMutationState]);

  const activeInFlightSeq = inFlightByMeeting[meetingId];
  const matchesActiveMutation =
    redactMutation.variables?.meetingId === meetingId &&
    redactMutation.variables?.seq === activeSeq;
  const isSubmitting =
    activeInFlightSeq !== undefined ||
    (redactMutation.isPending && matchesActiveMutation);
  const submitError =
    submitErrorState !== null && submitErrorState.meetingId === meetingId && submitErrorState.seq === activeSeq
      ? submitErrorState.error
      : matchesActiveMutation
        ? redactMutation.error
        : null;

  const handleToggleKey = useCallback((key: string, checked: boolean) => {
    setSelection((prev) => ({
      selected: toggleCandidateSelection(prev.selected, key, checked),
      tokens: prev.tokens,
    }));
  }, []);

  const handleSelectAll = useCallback(() => {
    setSelection((prev) => ({
      selected: defaultSelectedKeys(candidates),
      tokens: prev.tokens,
    }));
  }, [candidates]);

  const handleClearAll = useCallback(() => {
    setSelection((prev) => ({
      selected: new Set(),
      tokens: prev.tokens,
    }));
  }, []);

  const handleSelectKeys = useCallback((visibleKeys: readonly string[]) => {
    setSelection((prev) => ({
      selected: selectFilteredRedactionKeys(prev.selected, visibleKeys, REDACTION_SELECTIONS_MAX).selected,
      tokens: prev.tokens,
    }));
  }, []);

  const handleClearKeys = useCallback((visibleKeys: readonly string[]) => {
    setSelection((prev) => ({
      selected: clearFilteredRedactionKeys(prev.selected, visibleKeys).selected,
      tokens: prev.tokens,
    }));
  }, []);

  const handleRescan = () => {
    if (isSubmitting || inFlightByMeetingRef.current.has(meetingId)) return;
    resetMutationState(meetingId);
    void invalidateRedactionScanQueries(meetingId);
  };

  const handleReload = () => {
    if (isSubmitting || inFlightByMeetingRef.current.has(meetingId)) return;
    resetMutationState(meetingId);
    setSelection({ selected: new Set(), tokens: new Map() });
    void invalidateRedactionScanQueries(meetingId);
  };

  const handleConfirm = () => {
    if (isSubmitting || inFlightByMeetingRef.current.has(meetingId)) return;
    const items = resolveRedactionSubmitItems(candidates, selection.selected);
    if (!items) return;
    const seq = nextSeqRef.current + 1;
    nextSeqRef.current = seq;
    activeSeqRef.current = seq;
    inFlightByMeetingRef.current.set(meetingId, seq);
    setActiveSeq(seq);
    setSubmitErrorState(null);
    setInFlightByMeeting((cur) => ({ ...cur, [meetingId]: seq }));
    redactMutation.mutate({ meetingId, items, seq });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!isSubmitting && !inFlightByMeetingRef.current.has(meetingId)) onOpenChange(next);
      }}
    >
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="redaction-dialog"
        finalFocus={() => (confirmedCloseRef.current ? (doneRef?.current ?? true) : true)}
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDesc')}</DialogDescription>
        </DialogHeader>
        <RedactionReviewContent
          key={`${meetingId}-${filterResetEpoch}`}
          data={activeData}
          isLoading={candidatesQuery.isPending}
          queryError={candidatesQuery.error}
          sources={sources}
          selectedKeys={selection.selected}
          onToggleKey={handleToggleKey}
          onSelectAll={handleSelectAll}
          onClearAll={handleClearAll}
          onSelectKeys={handleSelectKeys}
          onClearKeys={handleClearKeys}
          onRescan={handleRescan}
          onConfirm={handleConfirm}
          onCancel={() => {
            if (!isSubmitting && !inFlightByMeetingRef.current.has(meetingId)) onOpenChange(false);
          }}
          onReload={handleReload}
          isSubmitting={isSubmitting}
          submitError={submitError}
          rescanPending={candidatesQuery.isFetching}
        />
      </DialogContent>
    </Dialog>
  );
}
