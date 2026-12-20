// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Pre-Publish Transcript Cleanup, PII Redaction & Export Workbench (#9774):
// PII kind and surface breakdown counts, Vietnamese diacritic-insensitive candidate filtering, selection cap
// helpers strictly respecting REDACTION_SELECTIONS_MAX, safe inline whole-word match segmentation for bulk
// draft word-fix previews (matching server NFC + redaction-mark skipping via plain React text nodes),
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
  kind?: RedactionKind | null | undefined;
  bucket?: RedactionSurfaceBucket | null | undefined;
  query?: string | null | undefined;
}

interface FilteredSelectionResult {
  selected: Set<string>;
  added: number;
  removed: number;
  hitCap: boolean;
  skippedForCap: number;
}

const LINE_BREAK_PATTERN = /(?:\r\n|[\t\n\r\v\f\u0085\u2028\u2029])/g;
const INVISIBLE_OR_LONE_SURROGATE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}]/gu;
const DISPLAY_UNSAFE_UNICODE_PATTERN = /(?:(?![\t\n\r])\p{Cc}|[\p{Cf}\p{Cs}\u{E0000}-\u{E007F}])/gu;
const REDACTION_KIND_SET: ReadonlySet<string> = new Set(REDACTION_KINDS);

function safeArray<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? (value as readonly T[]) : [];
}

function safeIterable(value: unknown): Iterable<unknown> {
  if (
    value != null &&
    typeof value === 'object' &&
    Symbol.iterator in value &&
    typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'
  ) {
    return value as Iterable<unknown>;
  }
  return [];
}

function safeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function sanitizeDisplayText(value: string): string {
  return value.replace(DISPLAY_UNSAFE_UNICODE_PATTERN, '');
}

function foldSafeSearchText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = value.replace(LINE_BREAK_PATTERN, ' ').replace(INVISIBLE_OR_LONE_SURROGATE_PATTERN, '');
  return foldSearchText(cleaned);
}

function lookupSurfaceBucket(surface: unknown): RedactionSurfaceBucket | undefined {
  if (typeof surface !== 'string' || !Object.hasOwn(SURFACE_TO_BUCKET, surface)) return undefined;
  return SURFACE_TO_BUCKET[surface as RedactionSurface];
}

function clampSelectionCap(max: number): number {
  if (typeof max !== 'number' || Number.isNaN(max)) return 0;
  if (max === Number.POSITIVE_INFINITY) return REDACTION_SELECTIONS_MAX;
  if (!Number.isFinite(max)) return 0;
  return Math.min(REDACTION_SELECTIONS_MAX, Math.max(0, Math.floor(max)));
}

/** Maps a fine-grained server redaction surface into its high-level filter bucket. */
export function redactionSurfaceBucket(surface: RedactionSurface): RedactionSurfaceBucket | undefined {
  return lookupSurfaceBucket(surface);
}

/** Returns non-zero PII candidate counts grouped by RedactionKind in canonical order. */
export function countRedactionKinds(candidates: readonly Pick<RedactionCandidate, 'kind'>[]): RedactionKindCount[] {
  const totals = new Map<RedactionKind, number>();
  for (const candidate of safeArray(candidates)) {
    if (candidate == null || typeof candidate !== 'object') continue;
    const kind = (candidate as { kind?: unknown }).kind;
    if (typeof kind !== 'string' || !REDACTION_KIND_SET.has(kind)) continue;
    totals.set(kind as RedactionKind, (totals.get(kind as RedactionKind) ?? 0) + 1);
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
  for (const candidate of safeArray(candidates)) {
    if (candidate == null || typeof candidate !== 'object') continue;
    const bucket = lookupSurfaceBucket((candidate as { surface?: unknown }).surface);
    if (bucket === undefined) continue;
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
  const safeCriteria = criteria != null && typeof criteria === 'object' ? criteria : undefined;
  const filterKind = safeCriteria?.kind;
  const filterBucket = safeCriteria?.bucket;
  const words = foldSafeSearchText(safeCriteria?.query)
    .split(' ')
    .filter((w) => w !== '');
  return safeArray(items).filter((item) => {
    if (item == null || typeof item !== 'object') return false;
    const candidate = (item as { candidate?: unknown }).candidate;
    if (candidate == null || typeof candidate !== 'object') return false;
    const rec = candidate as Partial<RedactionCandidate>;
    if (filterKind != null && rec.kind !== filterKind) return false;
    if (filterBucket != null && lookupSurfaceBucket(rec.surface) !== filterBucket) return false;
    if (words.length === 0) return true;
    const hay = foldSafeSearchText(
      `${safeString(rec.matchText)} ${safeString(rec.mark)} ${safeString(item.speaker)} ${safeString(item.excerptText)} ${safeString(item.surfaceLabel)} ${safeString(item.kindLabel)}`,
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
  const limit = clampSelectionCap(max);
  const next = new Set<string>();
  for (const key of safeIterable(currentSelected)) {
    if (typeof key !== 'string' || key === '') continue;
    if (next.size >= limit) break;
    next.add(key);
  }

  let added = 0;
  let skippedForCap = 0;
  const seenSkipped = new Set<string>();
  for (const key of safeArray(visibleKeys)) {
    if (typeof key !== 'string' || key === '') continue;
    if (next.has(key)) continue;
    if (next.size >= limit) {
      if (!seenSkipped.has(key)) {
        seenSkipped.add(key);
        skippedForCap += 1;
      }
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
  const visible = new Set<string>();
  for (const key of safeArray(visibleKeys)) {
    if (typeof key === 'string' && key !== '') visible.add(key);
  }
  const next = new Set<string>();
  const seen = new Set<string>();
  let removed = 0;
  for (const key of safeIterable(currentSelected)) {
    if (typeof key !== 'string' || key === '' || seen.has(key)) continue;
    seen.add(key);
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

function isInsideSurrogatePair(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function pushPreviewPart(parts: WordFixTextPart[], kind: WordFixTextPart['kind'], text: string): void {
  if (text === '') return;
  const last = parts[parts.length - 1];
  if (kind === 'text' && last !== undefined && last.kind === 'text') {
    last.text += text;
    return;
  }
  parts.push({ kind, text });
}

/**
 * Splits a transcript line into safe text and exact whole-word match parts for inline `from -> to` preview.
 * Mirrors server-side NFC exact whole-word matching (`wordOccurrences` in `transcript-replace.ts`) and skips
 * exact redaction marks, sanitizing displayed part text after splitting so preview matches stay aligned with
 * server rewrites. Never builds a RegExp.
 */
export function splitWordFixPreview(text: string, from: string): WordFixTextPart[] {
  if (typeof text !== 'string' || text === '') return [];
  const haystack = text.normalize('NFC');
  const needle = typeof from === 'string' ? from.normalize('NFC') : '';
  if (needle === '') {
    const clean = sanitizeDisplayText(haystack);
    return clean === '' ? [] : [{ kind: 'text', text: clean }];
  }

  const blocked = redactionMarkSpans(haystack);
  const parts: WordFixTextPart[] = [];
  let cursor = 0;
  let searchFrom = 0;

  for (;;) {
    const at = haystack.indexOf(needle, searchFrom);
    if (at < 0) break;
    const end = at + needle.length;
    const splitsPair = isInsideSurrogatePair(haystack, at) || isInsideSurrogatePair(haystack, end);
    const before = codePointBefore(haystack, at);
    const after = codePointAt(haystack, end);
    const overlapsRedaction = blocked.some((span) => at < span.end && end > span.start);
    if (!splitsPair && !overlapsRedaction && !WORD_CHAR.test(before) && !WORD_CHAR.test(after)) {
      if (at > cursor) {
        pushPreviewPart(parts, 'text', sanitizeDisplayText(haystack.slice(cursor, at)));
      }
      pushPreviewPart(parts, 'match', sanitizeDisplayText(haystack.slice(at, end)));
      cursor = end;
      searchFrom = cursor;
    } else {
      const code = haystack.codePointAt(at);
      searchFrom = at + (code !== undefined && code > 0xffff ? 2 : 1);
    }
  }

  if (cursor < haystack.length) {
    pushPreviewPart(parts, 'text', sanitizeDisplayText(haystack.slice(cursor)));
  }
  if (parts.length > 0) return parts;
  const fallback = sanitizeDisplayText(haystack);
  return fallback === '' ? [] : [{ kind: 'text', text: fallback }];
}

/** Filters offered word-fix lines by Vietnamese diacritic-insensitive speaker and transcript text search. */
export function filterWordFixMatches<M extends { segmentId: string }>(
  matches: readonly M[],
  segmentsById: ReadonlyMap<string, Pick<TranscriptSegment, 'text' | 'speakerLabel'>>,
  query: string,
): M[] {
  const validMatches = safeArray(matches).filter(
    (m): m is M =>
      m != null &&
      typeof m === 'object' &&
      typeof (m as { segmentId?: unknown }).segmentId === 'string' &&
      m.segmentId !== '',
  );
  const words = foldSafeSearchText(query)
    .split(' ')
    .filter((w) => w !== '');
  if (words.length === 0) return validMatches;
  const canLookup =
    segmentsById != null && typeof segmentsById === 'object' && typeof segmentsById.get === 'function';
  return validMatches.filter((m) => {
    const seg = canLookup ? segmentsById.get(m.segmentId) : undefined;
    const hay = foldSafeSearchText(`${safeString(seg?.speakerLabel)} ${safeString(seg?.text)}`);
    return words.every((w) => hay.includes(w));
  });
}

function normalizeOccurrences(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Computes selected and total line/occurrence counts across the full batch and currently filtered view. */
export function summarizeWordFixSelection(
  allMatches: readonly { segmentId: string; occurrences: number }[],
  visibleMatches: readonly { segmentId: string; occurrences: number }[],
  unticked: ReadonlySet<string>,
): WordFixSelectionStats {
  const canCheckUnticked =
    unticked != null && typeof unticked === 'object' && typeof unticked.has === 'function';
  const hasUnticked = (id: string): boolean => (canCheckUnticked ? unticked.has(id) : false);

  const seenAll = new Set<string>();
  let totalLines = 0;
  let selectedLines = 0;
  let selectedOccurrences = 0;
  let totalOccurrences = 0;
  for (const m of safeArray(allMatches)) {
    if (m == null || typeof m !== 'object') continue;
    const id = (m as { segmentId?: unknown }).segmentId;
    if (typeof id !== 'string' || id === '' || seenAll.has(id)) continue;
    seenAll.add(id);
    const count = normalizeOccurrences((m as { occurrences?: unknown }).occurrences);
    totalLines += 1;
    totalOccurrences += count;
    if (!hasUnticked(id)) {
      selectedLines += 1;
      selectedOccurrences += count;
    }
  }

  const seenVisible = new Set<string>();
  let visibleLines = 0;
  let visibleSelectedLines = 0;
  for (const m of safeArray(visibleMatches)) {
    if (m == null || typeof m !== 'object') continue;
    const id = (m as { segmentId?: unknown }).segmentId;
    if (typeof id !== 'string' || id === '' || seenVisible.has(id)) continue;
    seenVisible.add(id);
    visibleLines += 1;
    if (!hasUnticked(id)) {
      visibleSelectedLines += 1;
    }
  }

  return {
    selectedLines,
    selectedOccurrences,
    totalLines,
    totalOccurrences,
    visibleLines,
    visibleSelectedLines,
  };
}

/** Applies a Select all / Clear all toggle for the visible word-fix segment IDs without touching hidden lines. */
export function applyWordFixBulkSelection(
  currentUnticked: ReadonlySet<string>,
  visibleSegmentIds: readonly string[],
  selectAll: boolean,
): Set<string> {
  const next = new Set<string>();
  for (const id of safeIterable(currentUnticked)) {
    if (typeof id === 'string' && id !== '') next.add(id);
  }
  for (const id of safeArray(visibleSegmentIds)) {
    if (typeof id !== 'string' || id === '') continue;
    if (selectAll) next.delete(id);
    else next.add(id);
  }
  return next;
}
