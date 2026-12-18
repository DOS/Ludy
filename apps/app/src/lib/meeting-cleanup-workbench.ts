// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Pre-Publish Transcript Cleanup, PII Redaction & Export Workbench (#9774):
// PII kind and surface breakdown counts, Vietnamese diacritic-insensitive candidate filtering, selection cap
// helpers strictly respecting REDACTION_SELECTIONS_MAX, safe inline whole-word match segmentation for bulk
// draft word-fix previews (matching server NFC + redaction-mark skipping without dangerouslySetInnerHTML),
// and batch filter/count/toggle helpers. Zero AI and zero RPCs.
import {
  REDACTION_KINDS,
  REDACTION_MARK_BY_KIND,
  REDACTION_SELECTIONS_MAX,
  type RedactionCandidate,
  type RedactionKind,
  type RedactionSurface,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import { foldSearchText } from './meeting-series-workbench.ts';

const REDACTION_SURFACE_BUCKETS = ['transcript', 'summary', 'decisions', 'actions', 'notes', 'details'] as const;
export type RedactionSurfaceBucket = (typeof REDACTION_SURFACE_BUCKETS)[number];

const SURFACE_TO_BUCKET = {
  'transcript_segment.text': 'transcript',
  'transcript_segment.speaker_label': 'transcript',
  'meeting_result.summary': 'summary',
  'meeting_result.decision': 'decisions',
  'action_item.title': 'actions',
  'action_item.who_drafted': 'actions',
  'action_item.when_drafted': 'actions',
  'meeting_note.body': 'notes',
  'meeting.title': 'details',
  'meeting.place': 'details',
  'meeting_chapter.title': 'details',
  'meeting_label.label': 'details',
} as const satisfies Record<RedactionSurface, RedactionSurfaceBucket>;

interface RedactionKindCount {
  kind: RedactionKind;
  count: number;
}

interface RedactionSurfaceCount {
  bucket: RedactionSurfaceBucket;
  count: number;
}

interface RedactionSearchableItem {
  key: string;
  candidate: RedactionCandidate;
  speaker?: string | undefined;
  excerptText: string;
  surfaceLabel: string;
  kindLabel: string;
}

interface RedactionFilterCriteria {
  kind: RedactionKind | null;
  bucket: RedactionSurfaceBucket | null;
  query: string;
}

interface FilteredSelectionResult {
  selected: Set<string>;
  added: number;
  removed: number;
  hitCap: boolean;
  skippedForCap: number;
}

/** Maps a fine-grained server redaction surface into its high-level filter bucket. */
export function redactionSurfaceBucket(surface: RedactionSurface): RedactionSurfaceBucket {
  return SURFACE_TO_BUCKET[surface];
}

/** Returns non-zero PII candidate counts grouped by RedactionKind in canonical order. */
export function countRedactionKinds(candidates: readonly Pick<RedactionCandidate, 'kind'>[]): RedactionKindCount[] {
  const totals = new Map<RedactionKind, number>();
  for (const candidate of candidates) {
    totals.set(candidate.kind, (totals.get(candidate.kind) ?? 0) + 1);
  }
  const result: RedactionKindCount[] = [];
  for (const kind of REDACTION_KINDS) {
    const count = totals.get(kind) ?? 0;
    if (count > 0) result.push({ kind, count });
  }
  return result;
}

/** Returns non-zero PII candidate counts grouped by surface bucket in canonical order. */
export function countRedactionSurfaceBuckets(candidates: readonly Pick<RedactionCandidate, 'surface'>[]): RedactionSurfaceCount[] {
  const totals = new Map<RedactionSurfaceBucket, number>();
  for (const candidate of candidates) {
    const bucket = SURFACE_TO_BUCKET[candidate.surface];
    totals.set(bucket, (totals.get(bucket) ?? 0) + 1);
  }
  const result: RedactionSurfaceCount[] = [];
  for (const bucket of REDACTION_SURFACE_BUCKETS) {
    const count = totals.get(bucket) ?? 0;
    if (count > 0) result.push({ bucket, count });
  }
  return result;
}

/** Filters redaction candidates by optional PII kind, surface bucket, and Vietnamese diacritic-insensitive query. */
export function filterRedactionItems<T extends RedactionSearchableItem>(
  items: readonly T[],
  criteria: RedactionFilterCriteria,
): T[] {
  const words = foldSearchText(criteria.query)
    .split(' ')
    .filter((w) => w !== '');
  return items.filter((item) => {
    if (criteria.kind !== null && item.candidate.kind !== criteria.kind) return false;
    if (criteria.bucket !== null && SURFACE_TO_BUCKET[item.candidate.surface] !== criteria.bucket) return false;
    if (words.length === 0) return true;
    const hay = foldSearchText(
      `${item.candidate.matchText} ${item.candidate.mark} ${item.speaker ?? ''} ${item.excerptText} ${item.surfaceLabel} ${item.kindLabel}`,
    );
    return words.every((w) => hay.includes(w));
  });
}

/** Adds visible candidate keys to the selection set without ever exceeding `max` (REDACTION_SELECTIONS_MAX). */
export function selectFilteredRedactionKeys(
  currentSelected: ReadonlySet<string>,
  visibleKeys: readonly string[],
  max: number = REDACTION_SELECTIONS_MAX,
): FilteredSelectionResult {
  const limit = Math.max(0, max);
  const next = new Set<string>();
  for (const key of currentSelected) {
    if (next.size >= limit) break;
    next.add(key);
  }

  let added = 0;
  let skippedForCap = 0;
  for (const key of visibleKeys) {
    if (next.has(key)) continue;
    if (next.size >= limit) {
      skippedForCap += 1;
      continue;
    }
    next.add(key);
    added += 1;
  }

  return {
    selected: next,
    added,
    removed: 0,
    hitCap: skippedForCap > 0 || (next.size >= limit && added > 0),
    skippedForCap,
  };
}

/** Removes only the visible candidate keys from the selection set, leaving hidden selections untouched. */
export function clearFilteredRedactionKeys(
  currentSelected: ReadonlySet<string>,
  visibleKeys: readonly string[],
): FilteredSelectionResult {
  const visible = new Set(visibleKeys);
  const next = new Set<string>();
  let removed = 0;
  for (const key of currentSelected) {
    if (visible.has(key)) {
      removed += 1;
    } else {
      next.add(key);
    }
  }
  return {
    selected: next,
    added: 0,
    removed,
    hitCap: false,
    skippedForCap: 0,
  };
}

/** Minimum number of offered word-fix lines above which the quick-filter input is shown. */
export const WORD_FIX_FILTER_THRESHOLD = 5;

export interface WordFixTextPart {
  kind: 'text' | 'match';
  text: string;
}

interface WordFixSelectionStats {
  selectedLines: number;
  selectedOccurrences: number;
  totalLines: number;
  totalOccurrences: number;
  visibleLines: number;
  visibleSelectedLines: number;
}

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
const REDACTION_MARKS_NFC = Object.values(REDACTION_MARK_BY_KIND).map((mark) => mark.normalize('NFC'));

function redactionMarkSpans(haystack: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const mark of REDACTION_MARKS_NFC) {
    let from = 0;
    for (;;) {
      const at = haystack.indexOf(mark, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + mark.length });
      from = at + mark.length;
    }
  }
  return spans;
}

function codePointBefore(text: string, end: number): string {
  if (end <= 0) return '';
  const low = text.charCodeAt(end - 1);
  const high = end >= 2 ? text.charCodeAt(end - 2) : 0;
  return low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    ? text.slice(end - 2, end)
    : text.slice(end - 1, end);
}

function codePointAt(text: string, start: number): string {
  if (start >= text.length) return '';
  const code = text.codePointAt(start);
  return code === undefined ? '' : String.fromCodePoint(code);
}

/**
 * Splits a transcript line into safe text and exact whole-word match parts for inline `from -> to` preview.
 * Mirrors server-side NFC exact whole-word matching and skips exact redaction marks. Never builds a RegExp.
 */
export function splitWordFixPreview(text: string, from: string): WordFixTextPart[] {
  const haystack = text.normalize('NFC');
  const needle = from.normalize('NFC');
  if (haystack === '' || needle === '') {
    return haystack === '' ? [] : [{ kind: 'text', text: haystack }];
  }

  const blocked = redactionMarkSpans(haystack);
  const parts: WordFixTextPart[] = [];
  let cursor = 0;
  let searchFrom = 0;

  for (;;) {
    const at = haystack.indexOf(needle, searchFrom);
    if (at < 0) break;
    const before = codePointBefore(haystack, at);
    const after = codePointAt(haystack, at + needle.length);
    const overlapsRedaction = blocked.some((span) => at < span.end && at + needle.length > span.start);
    if (!overlapsRedaction && !WORD_CHAR.test(before) && !WORD_CHAR.test(after)) {
      if (at > cursor) {
        parts.push({ kind: 'text', text: haystack.slice(cursor, at) });
      }
      parts.push({ kind: 'match', text: haystack.slice(at, at + needle.length) });
      cursor = at + needle.length;
      searchFrom = cursor;
    } else {
      searchFrom = at + 1;
    }
  }

  if (cursor < haystack.length) {
    parts.push({ kind: 'text', text: haystack.slice(cursor) });
  }
  return parts.length > 0 ? parts : [{ kind: 'text', text: haystack }];
}

/** Filters offered word-fix lines by Vietnamese diacritic-insensitive speaker and transcript text search. */
export function filterWordFixMatches<M extends { segmentId: string }>(
  matches: readonly M[],
  segmentsById: ReadonlyMap<string, Pick<TranscriptSegment, 'text' | 'speakerLabel'>>,
  query: string,
): M[] {
  const words = foldSearchText(query)
    .split(' ')
    .filter((w) => w !== '');
  if (words.length === 0) return [...matches];
  return matches.filter((m) => {
    const seg = segmentsById.get(m.segmentId);
    const hay = foldSearchText(`${seg?.speakerLabel ?? ''} ${seg?.text ?? ''}`);
    return words.every((w) => hay.includes(w));
  });
}

/** Computes selected and total line/occurrence counts across the full batch and currently filtered view. */
export function summarizeWordFixSelection(
  allMatches: readonly { segmentId: string; occurrences: number }[],
  visibleMatches: readonly { segmentId: string; occurrences: number }[],
  unticked: ReadonlySet<string>,
): WordFixSelectionStats {
  let selectedLines = 0;
  let selectedOccurrences = 0;
  let totalOccurrences = 0;
  for (const m of allMatches) {
    totalOccurrences += m.occurrences;
    if (!unticked.has(m.segmentId)) {
      selectedLines += 1;
      selectedOccurrences += m.occurrences;
    }
  }

  let visibleSelectedLines = 0;
  for (const m of visibleMatches) {
    if (!unticked.has(m.segmentId)) {
      visibleSelectedLines += 1;
    }
  }

  return {
    selectedLines,
    selectedOccurrences,
    totalLines: allMatches.length,
    totalOccurrences,
    visibleLines: visibleMatches.length,
    visibleSelectedLines,
  };
}

/** Applies a Select all / Clear all toggle for the visible word-fix segment IDs without touching hidden lines. */
export function applyWordFixBulkSelection(
  currentUnticked: ReadonlySet<string>,
  visibleSegmentIds: readonly string[],
  selectAll: boolean,
): Set<string> {
  const next = new Set(currentUnticked);
  for (const id of visibleSegmentIds) {
    if (selectAll) next.delete(id);
    else next.add(id);
  }
  return next;
}
