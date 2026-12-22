// SPDX-License-Identifier: AGPL-3.0-only
// Code-assisted draft PII review dialog and quiet pre-publish nudge (#4001 Slice 3, D1-D7):
// deterministic detection only (works with AI off), recorder-only, never blocks publish,
// zero original text kept on confirm, and drops the recorder's private Vy results and draft translations.
import { useMutation, useQuery } from '@tanstack/react-query';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import {
  REDACTION_CANDIDATES_MAX,
  REDACTION_SELECTIONS_MAX,
  isReservedOrgSlug,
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
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  clearFilteredRedactionKeys,
  countRedactionKinds,
  countRedactionSurfaceBuckets,
  filterRedactionItems,
  selectFilteredRedactionKeys,
  type RedactionSurfaceBucket,
} from '../lib/meeting-cleanup-workbench.ts';
import { readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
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

const MAX_ERROR_DEPTH = 6;
const MAX_ERROR_NODES = 32;
const ERROR_WRAPPER_KEYS = ['data', 'cause', 'error', 'response'] as const;
const TASK_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const DEFAULT_EXCERPT_RADIUS = 36;
const MAX_EXCERPT_RADIUS = 200;

// Strips C0/C1 controls, BiDi overrides/isolates, invisible format marks, blank fillers, and lone surrogates
// while preserving valid emoji ZWJ and subdivision flag sequences.
const DISPLAY_LINE_BREAKS_RE = /(?:\r\n|[\t\n\r\v\f\u0085\u2028\u2029])+/gu;
const DISPLAY_UNSAFE_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}])/gu;
const DISPLAY_VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const DISPLAY_WHITESPACE_RUN_RE = /\s+/gu;

export type RedactionOrgFence = {
  orgScope: string;
  cacheEpoch: number;
};

function readOrgScope(): string {
  const live = readLiveOrgSlug();
  const slug = live !== undefined ? live : getCurrentOrg();
  return typeof slug === 'string' ? slug.trim() : '';
}

function captureOrgFence(): RedactionOrgFence {
  return {
    orgScope: readOrgScope(),
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function isSameOrgFence(origin: RedactionOrgFence): boolean {
  return readOrgScope() === origin.orgScope && getCacheEpoch(queryClient) === origin.cacheEpoch;
}

function makeFlightKey(orgScope: string, cacheEpoch: number, meetingId: string): string {
  return JSON.stringify([orgScope, cacheEpoch, meetingId]);
}

function readFieldSafely(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    return errorMessage(err);
  } catch {
    return errorMessage(null);
  }
}

function clampNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function normalizeExcerptRadius(radius: number): number {
  if (typeof radius !== 'number' || Number.isNaN(radius) || radius <= 0) return 0;
  if (radius === Number.POSITIVE_INFINITY) return DEFAULT_EXCERPT_RADIUS;
  if (!Number.isFinite(radius)) return 0;
  return Math.min(MAX_EXCERPT_RADIUS, Math.floor(radius));
}

function isReloadableCode(value: unknown): boolean {
  return typeof value === 'string' && RELOADABLE_ERROR_CODES.has(value.trim());
}

/** Strips BiDi overrides, C0/C1 controls, invisible fillers, and lone surrogates while keeping intentional spaces around excerpt marks. */
export function sanitizeRedactionDisplaySegment(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(DISPLAY_LINE_BREAKS_RE, ' ')
    .replace(DISPLAY_UNSAFE_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC');
  const withoutSelectors = cleaned.replace(DISPLAY_VARIATION_SELECTORS_RE, '');
  return withoutSelectors.trim() === '' ? withoutSelectors : cleaned;
}

/** Strips unsafe display characters and collapses whitespace for single-line labels (speaker, mark, accessible names). */
export function sanitizeRedactionDisplayLabel(raw: unknown): string {
  const cleaned = sanitizeRedactionDisplaySegment(raw).replace(DISPLAY_WHITESPACE_RUN_RE, ' ').trim();
  return cleaned.replace(DISPLAY_VARIATION_SELECTORS_RE, '').trim() === '' ? '' : cleaned;
}

/** Validates an org slug for task links against format rules and reserved root route segments. */
export function resolveSafeTaskSlug(slug?: string): string | undefined {
  const raw =
    slug !== undefined
      ? slug
      : typeof window === 'undefined'
        ? undefined
        : /^(?:\/o)?\/([^/]+)/.exec(window.location?.pathname ?? '')?.[1];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!TASK_SLUG_RE.test(trimmed)) return undefined;
  if (isReservedOrgSlug(trimmed)) return undefined;
  return trimmed;
}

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
  const safeCount = clampNonNegativeInt(count);
  return truncated ? `${safeCount}+` : String(safeCount);
}

export function formatRedactionTimestamp(seconds: number): string {
  const whole = clampNonNegativeInt(seconds);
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

/** Detects reloadable REDACTION_* error codes across direct and nested oRPC data/cause/error/response wrappers with bounded depth and getter safety. */
export function isRedactionReloadableError(error: unknown): boolean {
  if (isReloadableCode(error)) return true;
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return false;
  const seen = new Set<object>();
  const queue: Array<{ node: object; depth: number }> = [{ node: error, depth: 0 }];
  for (let head = 0; head < queue.length && seen.size < MAX_ERROR_NODES; head += 1) {
    const current = queue[head]!;
    if (seen.has(current.node)) continue;
    seen.add(current.node);

    if (isReloadableCode(readFieldSafely(current.node, 'code'))) return true;
    if (isReloadableCode(readFieldSafely(current.node, 'message'))) return true;

    if (current.depth >= MAX_ERROR_DEPTH) continue;
    for (const key of ERROR_WRAPPER_KEYS) {
      const child = readFieldSafely(current.node, key);
      if (isReloadableCode(child)) return true;
      if (child !== null && (typeof child === 'object' || typeof child === 'function') && !seen.has(child)) {
        queue.push({ node: child, depth: current.depth + 1 });
      }
    }
  }
  return false;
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
  const rawMatch = typeof matchText === 'string' ? matchText : '';
  const safeMatch = sanitizeRedactionDisplaySegment(rawMatch);
  if (
    !sourceText ||
    !chars ||
    typeof startPos !== 'number' ||
    typeof endPos !== 'number' ||
    !Number.isSafeInteger(startPos) ||
    !Number.isSafeInteger(endPos) ||
    startPos < 1 ||
    endPos <= startPos
  ) {
    return { before: '', match: safeMatch, after: '' };
  }
  const safeRadius = normalizeExcerptRadius(radius);
  if (safeRadius === 0) return { before: '', match: safeMatch, after: '' };
  const startIdx = startPos - 1;
  const endIdx = endPos - 1;
  if (startIdx >= 0 && endIdx <= chars.length && startIdx < endIdx && chars.slice(startIdx, endIdx).join('') === rawMatch) {
    const beforeStart = Math.max(0, startIdx - safeRadius);
    const afterEnd = Math.min(chars.length, endIdx + safeRadius);
    const before = `${beforeStart > 0 ? '...' : ''}${sanitizeRedactionDisplaySegment(chars.slice(beforeStart, startIdx).join(''))}`;
    const after = `${sanitizeRedactionDisplaySegment(chars.slice(endIdx, afterEnd).join(''))}${afterEnd < chars.length ? '...' : ''}`;
    return { before, match: safeMatch, after };
  }
  return { before: '', match: safeMatch, after: '' };
}

// Builds a bounded context excerpt around a 1-based Unicode code point span returned by ludy_kernel.text_detect.
export function buildCandidateExcerpt(
  sourceText: string | undefined,
  startPos: number,
  endPos: number,
  matchText: string,
  radius = DEFAULT_EXCERPT_RADIUS,
): RedactionExcerpt {
  return buildExcerptFromChars(
    sourceText,
    startPos,
    endPos,
    matchText,
    radius,
    typeof sourceText === 'string' && sourceText !== '' ? Array.from(sourceText) : undefined,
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
  const taskSlug = resolveSafeTaskSlug(slug);
  const safeCount = clampNonNegativeInt(count);
  const hasDone = Boolean(showDone && lastRedacted);
  const kindCounts = useMemo(
    () => (safeCount > 0 && candidates && candidates.length > 0 ? countRedactionKinds(candidates) : []),
    [safeCount, candidates],
  );
  if (safeCount === 0 && !hasDone) return null;

  const safeTaskIds = (Array.isArray(lastRedacted?.taskIds) ? lastRedacted.taskIds : [])
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && id !== '.' && id !== '..');
  const safeTasksOpenable = clampNonNegativeInt(lastRedacted?.tasksOpenable);
  const safeRedactedCount = clampNonNegativeInt(lastRedacted?.redactedCount);
  const safeDroppedVyResults = clampNonNegativeInt(lastRedacted?.droppedVyResults);
  const safeCancelledVyRuns = clampNonNegativeInt(lastRedacted?.cancelledVyRuns);
  const safeDroppedTranslations = clampNonNegativeInt(lastRedacted?.droppedTranslations);
  const safeDroppedQueuedMails = clampNonNegativeInt(lastRedacted?.droppedQueuedMails);
  const safeDroppedOwnNotes = clampNonNegativeInt(lastRedacted?.droppedOwnNotes);
  const safeTasksKeepTitle = clampNonNegativeInt(lastRedacted?.tasksKeepTitle);

  return (
    <div className="space-y-2">
      {hasDone && lastRedacted && (
        <div ref={doneRef} tabIndex={-1} className="outline-none" data-testid="redaction-done-status">
          <Notice>
            <div className="space-y-0.5 text-xs">
              <p className="font-medium">{t('doneSummary', { count: safeRedactedCount })}</p>
              {safeDroppedVyResults > 0 && <p>{t('doneVy', { count: safeDroppedVyResults })}</p>}
              {safeCancelledVyRuns > 0 && <p>{t('doneVyCancelled', { count: safeCancelledVyRuns })}</p>}
              {safeDroppedTranslations > 0 && <p>{t('doneTranslations', { count: safeDroppedTranslations })}</p>}
              {safeDroppedQueuedMails > 0 && <p>{t('doneMails', { count: safeDroppedQueuedMails })}</p>}
              {safeDroppedOwnNotes > 0 && <p data-testid="redaction-done-notes">{t('doneNotes', { count: safeDroppedOwnNotes })}</p>}
              {safeTasksKeepTitle > 0 && <p>{t('doneTasks', { count: safeTasksKeepTitle })}</p>}
              {taskSlug && safeTaskIds.length > 0 && (
                <ul className="list-inside list-disc" data-testid="redaction-task-links">
                  {safeTaskIds.map((id, i) => (
                    <li key={`${id}-${i}`}>
                      <a
                        href={`/${encodeURIComponent(taskSlug)}/tasks/${encodeURIComponent(id)}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`text-link underline ${PHONE_TARGET}`}
                      >
                        {t('doneTaskLink', { n: String(i + 1) })}
                      </a>
                    </li>
                  ))}
                </ul>
              )}
              {safeTasksOpenable > safeTaskIds.length && (
                <p data-testid="redaction-tasks-more">{t('doneTasksMore', { count: safeTasksOpenable - safeTaskIds.length })}</p>
              )}
              <p className="text-muted-foreground" data-testid="redaction-export-note">{t('doneExport')}</p>
            </div>
          </Notice>
        </div>
      )}
      {safeCount > 0 && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid={testId}>
          <div className="space-y-1">
            <p className="font-medium text-foreground">{t('nudgeTitle', { count: formatCandidateCount(safeCount, truncated) })}</p>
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
  safeMatchText: string;
  safeMark: string;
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
  const { key, candidate, speaker, timeText, excerpt, safeMatchText, safeMark } = entry;
  const kindLabel = t(`kinds.${candidate.kind as RedactionKind}`);

  return (
    <li data-testid="redaction-candidate" data-surface={candidate.surface} data-kind={candidate.kind}>
      <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3 text-sm max-md:min-h-11">
        <span className={`shrink-0 ${PHONE_TARGET} max-md:min-w-11 max-md:justify-center`}>
          <Checkbox
            checked={checked}
            disabled={disabled}
            onCheckedChange={(next) => onToggleKey(key, next === true)}
            aria-label={t('checkboxLabel', { kind: kindLabel, match: safeMatchText })}
            className="mt-1 max-md:mt-0 max-md:size-5"
          />
        </span>
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline">{kindLabel}</Badge>
            {candidate.surface === 'meeting_result.decision' &&
              typeof candidate.decisionIndex === 'number' &&
              Number.isInteger(candidate.decisionIndex) &&
              candidate.decisionIndex >= 0 && (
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
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">{safeMark}</code>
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
  const idPrefix = useId();
  const kindFiltersLabelId = `${idPrefix}-kind-filters-label`;
  const surfaceFiltersLabelId = `${idPrefix}-surface-filters-label`;
  const searchInputId = `${idPrefix}-search`;
  const searchLabelId = `${idPrefix}-search-label`;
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
      const excerpt = buildExcerptFromChars(
        source.text,
        candidate.startPos,
        candidate.endPos,
        candidate.matchText,
        DEFAULT_EXCERPT_RADIUS,
        chars,
      );
      const safeSpeaker = sanitizeRedactionDisplayLabel(source.speaker) || undefined;
      const safeMatchText = sanitizeRedactionDisplayLabel(candidate.matchText);
      const safeMark = sanitizeRedactionDisplayLabel(candidate.mark);
      const safeTimeText =
        typeof candidate.startSeconds === 'number' &&
        Number.isFinite(candidate.startSeconds) &&
        candidate.startSeconds >= 0
          ? formatRedactionTimestamp(candidate.startSeconds)
          : null;
      const entry: PreparedCandidate = {
        key,
        candidate,
        speaker: safeSpeaker,
        timeText: safeTimeText,
        excerpt,
        excerptText: `${excerpt.before}${excerpt.match}${excerpt.after}`,
        safeMatchText,
        safeMark,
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
            <div className="space-y-1">
              <span id={kindFiltersLabelId} className="sr-only">
                {t('filterKindsLabel')}
              </span>
              <div
                role="group"
                aria-labelledby={kindFiltersLabelId}
                className="flex flex-wrap items-center gap-1.5"
                data-testid="redaction-kind-filters"
              >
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
            </div>
          )}

          {surfaceCounts.length > 0 && (
            <div className="space-y-1">
              <span id={surfaceFiltersLabelId} className="sr-only">
                {t('filterSurfacesLabel')}
              </span>
              <div
                role="group"
                aria-labelledby={surfaceFiltersLabelId}
                className="flex flex-wrap items-center gap-1.5"
                data-testid="redaction-surface-filters"
              >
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
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            <label id={searchLabelId} htmlFor={searchInputId} className="sr-only">
              {t('searchLabel')}
            </label>
            <Input
              id={searchInputId}
              type="search"
              aria-labelledby={searchLabelId}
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
                aria-controls={searchInputId}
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
        <div role="alert" className="space-y-2" data-testid="redaction-error">
          <ErrorText>{safeErrorMessage(activeError)}</ErrorText>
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
  fence: RedactionOrgFence;
  flightKey: string;
}

function invalidateIfSameOrg(
  origin: RedactionOrgFence,
  filters: Parameters<typeof queryClient.invalidateQueries>[0],
): Promise<void> {
  if (!isSameOrgFence(origin)) return Promise.resolve();
  return queryClient.invalidateQueries(filters);
}

// Explicit per-meeting invalidation for the audited candidate scan and its source surfaces.
function invalidateRedactionScanQueries(targetMeetingId: string, origin: RedactionOrgFence): Promise<void> {
  if (!isSameOrgFence(origin)) return Promise.resolve();
  const input = { meetingId: targetMeetingId };
  return Promise.all([
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) }),
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.get.key({ input }) }),
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.transcript.get.key({ input }) }),
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.get.key({ input }) }),
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.chaptersGet.key({ input }) }),
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.notesGet.key({ input }) }),
    invalidateIfSameOrg(origin, { queryKey: orpc.meetings.label.list.key({ input }) }),
  ]).then(() => undefined);
}

// Per-meeting invalidation after redaction succeeds: awaits core scan/surface invalidations and triggers derived, target-scoped ask, and list/search refreshes without blocking dialog close.
function invalidateRedactedMeetingQueries(targetMeetingId: string, origin: RedactionOrgFence): Promise<void> {
  if (!isSameOrgFence(origin)) return Promise.resolve();
  const input = { meetingId: targetMeetingId };
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.translation.get.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.translation.status.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.translation.source.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.translation.transcriptGet.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.translation.transcriptStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.summaryStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.chaptersStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.speakerGuessStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.speakerSuggestions.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.results.enhancePreview.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.notesMinutes.status.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.followup.draft.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.followup.noteStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.liveStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.speakingStyle.get.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.tracker.hits.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.transcript.status.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.transcript.wordMatches.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.transcript.wordLookalikesStatus.key({ input }) });
  void invalidateIfSameOrg(origin, {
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
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.highlight.list.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.label.suggestStatus.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.shareCheck.status.key({ input }) });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.list.key() });
  void invalidateIfSameOrg(origin, { queryKey: orpc.meetings.search.key() });
  return invalidateRedactionScanQueries(targetMeetingId, origin);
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
  const renderFence = captureOrgFence();
  const flightKey = makeFlightKey(renderFence.orgScope, renderFence.cacheEpoch, meetingId);
  const candidatesQuery = useRedactCandidatesQuery(meetingId, enabled || open);

  const [selection, setSelection] = useState<{ selected: Set<string>; tokens: Map<string, string> }>(() => ({
    selected: new Set(),
    tokens: new Map(),
  }));
  const [filterResetEpoch, setFilterResetEpoch] = useState(0);
  const [activeSeq, setActiveSeq] = useState(0);
  const [inFlightByMeeting, setInFlightByMeeting] = useState<Record<string, number>>({});
  const [rescanInFlight, setRescanInFlight] = useState<Record<string, number>>({});
  const [submitErrorState, setSubmitErrorState] = useState<{ flightKey: string; seq: number; error: unknown } | null>(null);
  const confirmedCloseRef = useRef(false);
  const prevFlightKeyRef = useRef(flightKey);
  const mountedRef = useRef(false);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const activeFlightKeyRef = useRef(flightKey);
  activeFlightKeyRef.current = flightKey;
  const openRef = useRef(open);
  openRef.current = open;
  const onRedactedRef = useRef(onRedacted);
  onRedactedRef.current = onRedacted;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const nextSeqRef = useRef(0);
  const activeSeqRef = useRef(0);
  const inFlightByMeetingRef = useRef<Map<string, number>>(new Map());
  const nextRescanTokenRef = useRef(0);
  const rescanInFlightRef = useRef<Map<string, number>>(new Map());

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
      if (!isSameOrgFence(vars.fence)) return;
      await invalidateRedactedMeetingQueries(vars.meetingId, vars.fence);
      if (
        !mountedRef.current ||
        !isSameOrgFence(vars.fence) ||
        activeFlightKeyRef.current !== vars.flightKey ||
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
        !isSameOrgFence(vars.fence) ||
        activeFlightKeyRef.current !== vars.flightKey ||
        activeMeetingIdRef.current !== vars.meetingId ||
        activeSeqRef.current !== vars.seq
      ) {
        return;
      }
      setSubmitErrorState({ flightKey: vars.flightKey, seq: vars.seq, error });
    },
    onSettled: (_data, _error, vars) => {
      if (inFlightByMeetingRef.current.get(vars.flightKey) === vars.seq) {
        inFlightByMeetingRef.current.delete(vars.flightKey);
      }
      if (!mountedRef.current || !isSameOrgFence(vars.fence)) return;
      setInFlightByMeeting((cur) => {
        if (cur[vars.flightKey] !== vars.seq) return cur;
        const next = { ...cur };
        delete next[vars.flightKey];
        return next;
      });
    },
  });

  const resetMutationState = useCallback((targetFlightKey: string) => {
    confirmedCloseRef.current = false;
    setSubmitErrorState(null);
    if (!rescanInFlightRef.current.has(targetFlightKey)) {
      setRescanInFlight((cur) => {
        if (cur[targetFlightKey] === undefined) return cur;
        const next = { ...cur };
        delete next[targetFlightKey];
        return next;
      });
    }
    const pendingSeq = inFlightByMeetingRef.current.get(targetFlightKey);
    if (pendingSeq !== undefined) {
      activeSeqRef.current = pendingSeq;
      setActiveSeq(pendingSeq);
      return;
    }
    setInFlightByMeeting((cur) => {
      if (cur[targetFlightKey] === undefined) return cur;
      const next = { ...cur };
      delete next[targetFlightKey];
      return next;
    });
    const nextSeq = nextSeqRef.current + 1;
    nextSeqRef.current = nextSeq;
    activeSeqRef.current = nextSeq;
    setActiveSeq(nextSeq);
    redactMutation.reset();
  }, [redactMutation.reset]);

  // Initialize cleanly on open, meeting switch, or org/cache-epoch switch, and sync user toggles purely when candidates refetch (React StrictMode-safe).
  const wasOpenRef = useRef(false);
  useEffect(() => {
    const scopeChanged = prevFlightKeyRef.current !== flightKey;
    if (scopeChanged) {
      prevFlightKeyRef.current = flightKey;
    }
    if (!open) {
      wasOpenRef.current = false;
      if (scopeChanged) {
        resetMutationState(flightKey);
        setFilterResetEpoch((n) => n + 1);
        setSelection({ selected: new Set(), tokens: new Map() });
      }
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (justOpened || scopeChanged) {
      resetMutationState(flightKey);
      setFilterResetEpoch((n) => n + 1);
      setSelection(syncSelectedKeys(candidates, new Set(), new Map()));
      if (isSameOrgFence(renderFence)) {
        void candidatesQuery.refetch({ cancelRefetch: false });
      }
      return;
    }
    setSelection((prev) => syncSelectedKeys(candidates, prev.selected, prev.tokens));
  }, [open, flightKey, candidateFingerprint, candidatesQuery.dataUpdatedAt, resetMutationState]);

  const activeInFlightSeq = inFlightByMeeting[flightKey];
  const matchesActiveMutation =
    redactMutation.variables?.flightKey === flightKey &&
    redactMutation.variables?.seq === activeSeq;
  const isSubmitting =
    activeInFlightSeq !== undefined ||
    (redactMutation.isPending && matchesActiveMutation);
  const submitError =
    submitErrorState !== null && submitErrorState.flightKey === flightKey && submitErrorState.seq === activeSeq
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

  const releaseRescanLock = (targetFlightKey: string, token: number, origin: RedactionOrgFence) => {
    if (rescanInFlightRef.current.get(targetFlightKey) === token) {
      rescanInFlightRef.current.delete(targetFlightKey);
    }
    if (!mountedRef.current || !isSameOrgFence(origin)) return;
    setRescanInFlight((cur) => {
      if (cur[targetFlightKey] !== token) return cur;
      const next = { ...cur };
      delete next[targetFlightKey];
      return next;
    });
  };

  const startScanInvalidation = (resetSelection: boolean) => {
    if (!isSameOrgFence(renderFence)) return;
    if (
      isSubmitting ||
      inFlightByMeetingRef.current.has(flightKey) ||
      rescanInFlightRef.current.has(flightKey) ||
      candidatesQuery.isFetching
    ) {
      return;
    }
    const token = nextRescanTokenRef.current + 1;
    nextRescanTokenRef.current = token;
    rescanInFlightRef.current.set(flightKey, token);
    setRescanInFlight((cur) => ({ ...cur, [flightKey]: token }));
    resetMutationState(flightKey);
    if (resetSelection) {
      setSelection({ selected: new Set(), tokens: new Map() });
    }
    let scanPromise: Promise<void>;
    try {
      scanPromise = invalidateRedactionScanQueries(meetingId, renderFence);
    } catch {
      releaseRescanLock(flightKey, token, renderFence);
      return;
    }
    void scanPromise.then(
      () => releaseRescanLock(flightKey, token, renderFence),
      () => releaseRescanLock(flightKey, token, renderFence),
    );
  };

  const handleRescan = () => {
    startScanInvalidation(false);
  };

  const handleReload = () => {
    startScanInvalidation(true);
  };

  const handleConfirm = () => {
    if (!isSameOrgFence(renderFence)) return;
    if (isSubmitting || inFlightByMeetingRef.current.has(flightKey)) return;
    const items = resolveRedactionSubmitItems(candidates, selection.selected);
    if (!items) return;
    const seq = nextSeqRef.current + 1;
    nextSeqRef.current = seq;
    activeSeqRef.current = seq;
    inFlightByMeetingRef.current.set(flightKey, seq);
    setActiveSeq(seq);
    setSubmitErrorState(null);
    setInFlightByMeeting((cur) => ({ ...cur, [flightKey]: seq }));
    redactMutation.mutate({ meetingId, items, seq, fence: renderFence, flightKey });
  };

  const rescanPending = candidatesQuery.isFetching || rescanInFlight[flightKey] !== undefined;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!isSubmitting && !inFlightByMeetingRef.current.has(flightKey)) onOpenChange(next);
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
          key={`${flightKey}-${filterResetEpoch}`}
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
            if (!isSubmitting && !inFlightByMeetingRef.current.has(flightKey)) onOpenChange(false);
          }}
          onReload={handleReload}
          isSubmitting={isSubmitting}
          submitError={submitError}
          rescanPending={rescanPending}
        />
      </DialogContent>
    </Dialog>
  );
}
