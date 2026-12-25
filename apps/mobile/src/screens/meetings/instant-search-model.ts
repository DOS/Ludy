// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe instant search & canonical 5+1 marker engine for Mobile Meetings
// (Initiative 4K-3, issue #12970). Uses explicit UTF-16 scanners and NFD combining-mark
// folding with zero Unicode property escapes, zero regex lookbehinds, and zero raw HTML.

import type { Locale } from '../approvals/format.ts';
import type { CachedMeetingsSnapshot } from './cache.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { linesOf, type MeetingHighlight } from './highlights.ts';
import {
  buildOnlineMobileKnowledgeHits,
  cleanMobileKnowledgeQuery,
  detectMobilePaymentPromise,
  foldVietnameseForSearch,
  searchOfflineMeetingKnowledge,
  type MobileKnowledgeHit,
} from './hub-smart-views-model.ts';
import type { PersistedLiveRecordingNotes } from './live-notes-offline-store.ts';
import {
  findActiveSegmentIndex,
  findChapterTranscriptSegmentIndex,
  foldSearchWord,
  splitMatchedSnippetParts,
  type DecisionRegisterRow,
  type MeetingListItem,
  type MeetingSearchHit,
  type MeetingTranscriptSegment,
  type OpenActionItemRow,
} from './model.ts';
import type {
  CachedMomentCategory,
  CachedMomentItem,
  CachedMomentsSearchSnapshot,
} from './moments-search-cache.ts';
import { formatQuickNoteLine } from './recording-model.ts';

export const MOBILE_MOMENT_CATEGORIES = [
  'decision',
  'pricing',
  'action',
  'risk',
  'question',
  'important',
] as const;
export type MobileMomentCategory = (typeof MOBILE_MOMENT_CATEGORIES)[number];

export const MOBILE_MARKER_FILTER_CHIPS = [
  'all',
  'decision',
  'pricing',
  'action',
  'risk',
  'question',
] as const;
export type MobileMarkerFilterChip = (typeof MOBILE_MARKER_FILTER_CHIPS)[number];

export const MOBILE_SEARCH_SOURCE_TABS = [
  'all',
  'transcript',
  'moments',
  'meetings',
] as const;
export type MobileSearchSourceTab = (typeof MOBILE_SEARCH_SOURCE_TABS)[number];

export type MobileInstantSearchHitSource =
  | 'transcript'
  | 'moment'
  | 'decision'
  | 'action'
  | 'meeting';

export const INSTANT_SEARCH_ONLINE_DECISIONS_LIMIT = 25;
export const INSTANT_SEARCH_ONLINE_ACTIONS_LIMIT = 25;
export const INSTANT_SEARCH_ONLINE_QUOTES_LIMIT = 20;
export const INSTANT_SEARCH_ONLINE_REEL_LIMIT = 30;
export const INSTANT_SEARCH_ONLINE_NOTES_MEETINGS_LIMIT = 10;

const MAX_PARSED_MARKERS_PER_NOTE = 120;
const MAX_QUERY_TOKENS = 8;
const MAX_SNIPPET_CHARS = 180;
const MAX_TIMESTAMP_SECONDS = 86_400;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MobileSnippetSpan {
  readonly text: string;
  readonly matched: boolean;
}

export interface ParsedCanonicalMarkerLine {
  readonly lineIndex: number;
  readonly startSeconds: number;
  readonly category: MobileMomentCategory;
  readonly rawTag: string;
  readonly text: string;
}

export interface MobileInstantSearchHit {
  readonly key: string;
  readonly sourceKind: MobileInstantSearchHitSource;
  readonly markerCategory: MobileMomentCategory | null;
  readonly origin: 'offline' | 'online';
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly heldAt: string;
  readonly text: string;
  readonly snippet: string;
  readonly speakerOrOwner: string;
  readonly segmentId: string | null;
  readonly startSeconds: number | null;
  readonly isDraft: boolean;
  readonly isPaymentPromise: boolean;
  readonly promiseDates: readonly string[];
  readonly dueLabel: string | null;
  readonly overdue: boolean;
  readonly isLiveRecording: boolean;
  readonly score: number;
}

export interface MobileInstantSearchCounts {
  readonly total: number;
  readonly meetingCount: number;
  readonly markers: Readonly<Record<MobileMarkerFilterChip, number>>;
  readonly sources: Readonly<Record<MobileSearchSourceTab, number>>;
}

export interface OnlineReelCaptionSegment {
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly speakerLabel: string | null;
  readonly text: string;
}

export interface OnlineReelSearchItem {
  readonly highlightId: string;
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly meetingStartedAt?: string | null;
  readonly heldAt?: string | null;
  readonly startSeconds: number;
  readonly clipEndSeconds?: number | null;
  readonly quote?: string | null;
  readonly speakerLabel?: string | null;
  readonly captionSegments?: readonly OnlineReelCaptionSegment[];
  readonly mine?: boolean;
}

export interface OnlineRecorderNoteSource {
  readonly meetingId: string;
  readonly meetingTitle: string;
  readonly heldAt: string;
  readonly body: string;
}

export interface MobileInstantSearchCopy {
  readonly offlineBannerTitle: string;
  readonly savedOnDeviceBadge: string;
  readonly onlineSourceBadge: string;
  readonly liveRecordingBadge: string;
  readonly liveRecordingFallbackTitle: string;
  readonly markerSectionLabel: string;
  readonly sourceSectionLabel: string;
  readonly markerChips: Readonly<Record<MobileMarkerFilterChip, string>>;
  readonly momentBadges: Readonly<Record<MobileMomentCategory, string>>;
  readonly sourceTabs: Readonly<Record<MobileSearchSourceTab, string>>;
  readonly sourceBadges: Readonly<Record<MobileInstantSearchHitSource, string>>;
  readonly jumpAtClockA11y: (clock: string) => string;
  readonly resetFiltersLabel: string;
  readonly untitledMeeting: string;
  readonly reelSourceName: string;
  readonly notesSourceName: string;
}

const INSTANT_SEARCH_COPY: Readonly<Record<Locale, MobileInstantSearchCopy>> = {
  vi: {
    offlineBannerTitle: 'Đang ngoại tuyến (tìm trong dữ liệu đã lưu)',
    savedOnDeviceBadge: 'Đã lưu trên máy',
    onlineSourceBadge: 'Máy chủ',
    liveRecordingBadge: 'Đang ghi âm',
    liveRecordingFallbackTitle: 'Ghi chú cuộc họp đang ghi',
    markerSectionLabel: 'Loại mốc đánh dấu',
    sourceSectionLabel: 'Nguồn kết quả',
    markerChips: {
      all: 'Tất cả',
      decision: 'Quyết định',
      pricing: 'Giá/Chốt',
      action: 'Việc cần làm',
      risk: 'Rủi ro',
      question: 'Câu hỏi',
    },
    momentBadges: {
      decision: 'Quyết định',
      pricing: 'Giá/Chốt',
      action: 'Việc cần làm',
      risk: 'Rủi ro',
      question: 'Câu hỏi',
      important: 'Quan trọng',
    },
    sourceTabs: {
      all: 'Tất cả',
      transcript: 'Bản ghi',
      moments: 'Mốc đánh dấu',
      meetings: 'Cuộc họp',
    },
    sourceBadges: {
      transcript: 'Bản ghi',
      moment: 'Mốc đánh dấu',
      decision: 'Quyết định',
      action: 'Việc cần làm',
      meeting: 'Cuộc họp',
    },
    jumpAtClockA11y: (clock) => `Nhảy tới mốc ${clock}`,
    resetFiltersLabel: 'Đặt lại bộ lọc',
    untitledMeeting: 'Cuộc họp chưa đặt tên',
    reelSourceName: 'Đoạn nổi bật',
    notesSourceName: 'Ghi chú đánh dấu',
  },
  en: {
    offlineBannerTitle: 'Offline (searching saved data)',
    savedOnDeviceBadge: 'Saved on device',
    onlineSourceBadge: 'Server',
    liveRecordingBadge: 'Recording now',
    liveRecordingFallbackTitle: 'Active recording notes',
    markerSectionLabel: 'Marker type',
    sourceSectionLabel: 'Result source',
    markerChips: {
      all: 'All',
      decision: 'Decision',
      pricing: 'Pricing/Deal',
      action: 'Action',
      risk: 'Risk',
      question: 'Question',
    },
    momentBadges: {
      decision: 'Decision',
      pricing: 'Pricing/Deal',
      action: 'Action',
      risk: 'Risk',
      question: 'Question',
      important: 'Important',
    },
    sourceTabs: {
      all: 'All',
      transcript: 'Transcripts',
      moments: 'Marked moments',
      meetings: 'Meetings',
    },
    sourceBadges: {
      transcript: 'Transcript',
      moment: 'Marked moment',
      decision: 'Decision',
      action: 'Action',
      meeting: 'Meeting',
    },
    jumpAtClockA11y: (clock) => `Jump to ${clock}`,
    resetFiltersLabel: 'Reset filters',
    untitledMeeting: 'Untitled meeting',
    reelSourceName: 'Highlights',
    notesSourceName: 'Marked notes',
  },
};

export function getMobileInstantSearchCopy(locale: Locale): MobileInstantSearchCopy {
  return locale === 'en' ? INSTANT_SEARCH_COPY.en : INSTANT_SEARCH_COPY.vi;
}

const FOLDED_TAG_TO_CATEGORY = new Map<string, MobileMomentCategory>([
  ['quyet dinh', 'decision'],
  ['decision', 'decision'],
  ['gia/chot', 'pricing'],
  ['gia / chot', 'pricing'],
  ['pricing/deal', 'pricing'],
  ['pricing / deal', 'pricing'],
  ['pricing', 'pricing'],
  ['deal', 'pricing'],
  ['viec can lam', 'action'],
  ['action', 'action'],
  ['action item', 'action'],
  ['todo', 'action'],
  ['rui ro', 'risk'],
  ['risk', 'risk'],
  ['cau hoi', 'question'],
  ['question', 'question'],
  ['quan trong', 'important'],
  ['important', 'important'],
  ['★', 'important'],
]);

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isTokenSeparatorCode(code: number): boolean {
  return (
    code <= 0x20 ||
    (code >= 0x21 && code <= 0x2f) ||
    (code >= 0x3a && code <= 0x40) ||
    (code >= 0x5b && code <= 0x60) ||
    (code >= 0x7b && code <= 0x7e)
  );
}

function splitFoldedWords(folded: string): string[] {
  if (folded.length === 0) return [];
  const words: string[] = [];
  let start = -1;
  for (let i = 0; i < folded.length; i += 1) {
    const sep = isTokenSeparatorCode(folded.charCodeAt(i));
    if (sep) {
      if (start !== -1) {
        words.push(folded.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) words.push(folded.slice(start));
  return words;
}

function tokenizeQuery(query: string): string[] {
  const folded = foldVietnameseForSearch(query);
  if (folded.length === 0) return [];
  const words = splitFoldedWords(folded);
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const w of words) {
    if (w.length === 0 || seen.has(w)) continue;
    seen.add(w);
    tokens.push(w);
    if (tokens.length >= MAX_QUERY_TOKENS) break;
  }
  return tokens;
}

function matchesTokens(
  fields: readonly (string | null | undefined)[],
  tokens: readonly string[],
): boolean {
  if (tokens.length === 0) return false;
  const combined = fields
    .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
    .join(' ');
  if (combined.length === 0) return false;
  const folded = foldVietnameseForSearch(combined);
  if (folded.length === 0) return false;
  const words = splitFoldedWords(folded);
  return tokens.every((tok) => words.some((w) => w.startsWith(tok)) || folded.includes(tok));
}

function parseLeadingTimestampBracket(line: string): {
  seconds: number;
  afterIndex: number;
} | null {
  if (line.length < 6 || line.charCodeAt(0) !== 0x5b) return null; // '['
  const closeIdx = line.indexOf(']', 1);
  if (closeIdx <= 1 || closeIdx > 10) return null;

  const inner = line.slice(1, closeIdx);
  const parts: number[] = [];
  let current = 0;
  let digits = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const code = inner.charCodeAt(i);
    if (code === 0x3a) {
      if (digits === 0 || digits > 3 || parts.length >= 2) return null;
      parts.push(current);
      current = 0;
      digits = 0;
    } else if (isAsciiDigit(code)) {
      current = current * 10 + (code - 0x30);
      digits += 1;
      if (digits > 3) return null;
    } else {
      return null;
    }
  }
  if (digits === 0) return null;
  parts.push(current);

  let totalSeconds = 0;
  if (parts.length === 2) {
    const mins = parts[0] ?? 0;
    const secs = parts[1] ?? 0;
    if (secs >= 60) return null;
    totalSeconds = mins * 60 + secs;
  } else if (parts.length === 3) {
    const hrs = parts[0] ?? 0;
    const mins = parts[1] ?? 0;
    const secs = parts[2] ?? 0;
    if (mins >= 60 || secs >= 60) return null;
    totalSeconds = hrs * 3600 + mins * 60 + secs;
  } else {
    return null;
  }

  if (!Number.isFinite(totalSeconds) || totalSeconds < 0 || totalSeconds > MAX_TIMESTAMP_SECONDS) {
    return null;
  }
  return { seconds: totalSeconds, afterIndex: closeIdx + 1 };
}

function normalizeTagKey(rawInner: string): string {
  const cleaned = sanitizeHermesDisplayLine(rawInner);
  if (cleaned === '★') return '★';
  const folded = foldVietnameseForSearch(cleaned);
  let normalized = '';
  for (let i = 0; i < folded.length; i += 1) {
    const ch = folded.charAt(i);
    if (ch === '/') {
      if (normalized.endsWith(' ')) normalized = normalized.slice(0, -1);
      normalized += '/';
      while (i + 1 < folded.length && folded.charAt(i + 1) === ' ') {
        i += 1;
      }
    } else {
      normalized += ch;
    }
  }
  return normalized.trim();
}

/**
 * Linear O(n) Hermes-safe parser for canonical 5+1 marker lines:
 * `[mm:ss] [Quyết định|Giá/Chốt|Việc cần làm|Rủi ro|Câu hỏi|Quan trọng|★] ...`
 * Supports both VI and EN tags, `[h:mm:ss]`, bare `★` bookmarks, and checklist `- [ ]` lines.
 */
export function parseCanonicalMarkerLines(
  rawBody: string | null | undefined,
): ParsedCanonicalMarkerLine[] {
  if (typeof rawBody !== 'string' || rawBody.length === 0) return [];
  const results: ParsedCanonicalMarkerLine[] = [];
  let lineIndex = 0;
  let lineStart = 0;

  for (let i = 0; i <= rawBody.length; i += 1) {
    const isEnd = i === rawBody.length;
    const code = isEnd ? 0x0a : rawBody.charCodeAt(i);
    if (code !== 0x0a && code !== 0x0d) continue;

    if (i > lineStart && results.length < MAX_PARSED_MARKERS_PER_NOTE) {
      const cleaned = sanitizeHermesDisplayLine(rawBody.slice(lineStart, i));
      const ts = parseLeadingTimestampBracket(cleaned);
      if (ts !== null) {
        let rest = cleaned.slice(ts.afterIndex).trim();
        let category: MobileMomentCategory = 'important';
        let rawTag = '';

        if (rest.startsWith('[')) {
          const closeIdx = rest.indexOf(']');
          if (closeIdx > 1 && closeIdx <= 40) {
            const inner = rest.slice(1, closeIdx);
            const nextChar = rest.charAt(closeIdx + 1);
            if (nextChar === '' || nextChar === ' ') {
              const mapped = FOLDED_TAG_TO_CATEGORY.get(normalizeTagKey(inner));
              if (mapped) {
                category = mapped;
                rawTag = inner.trim();
                rest = rest.slice(closeIdx + 1).trim();
              }
            }
          }
        } else if (rest.startsWith('★')) {
          const nextChar = rest.charAt(1);
          if (nextChar === '' || nextChar === ' ') {
            category = 'important';
            rawTag = '★';
            rest = rest.slice(1).trim();
          }
        } else if (rest.startsWith('- [ ] ') || rest === '- [ ]') {
          category = 'action';
          rawTag = '- [ ]';
          rest = rest.slice(5).trim();
        }

        const displayText = rest.length > 0 ? rest : rawTag || '★';
        results.push({
          lineIndex,
          startSeconds: ts.seconds,
          category,
          rawTag,
          text: displayText,
        });
      }
    }

    if (code === 0x0d && i + 1 < rawBody.length && rawBody.charCodeAt(i + 1) === 0x0a) {
      i += 1;
    }
    lineStart = i + 1;
    lineIndex += 1;
  }

  return results;
}

function sliceUtf16Safe(value: string, start: number, end: number): string {
  let s = Math.max(0, Math.min(start, value.length));
  let e = Math.max(s, Math.min(end, value.length));
  if (s > 0 && s < value.length) {
    const c = value.charCodeAt(s);
    if (c >= 0xdc00 && c <= 0xdfff) s += 1;
  }
  if (e > s && e < value.length) {
    const c = value.charCodeAt(e - 1);
    if (c >= 0xd800 && c <= 0xdbff) e -= 1;
  }
  return value.slice(s, e);
}

/**
 * Builds a bounded windowed snippet around the first query match (UTF-16 surrogate-safe).
 */
export function buildWindowedSnippet(
  rawText: string,
  query: string,
  maxChars = MAX_SNIPPET_CHARS,
): string {
  const cleaned = sanitizeHermesDisplayLine(rawText);
  if (cleaned.length <= maxChars) return cleaned;

  const parts = splitMatchedSnippetParts(cleaned, query);
  let firstMatchOffset = -1;
  let cursor = 0;
  for (const part of parts) {
    if (part.mark) {
      firstMatchOffset = cursor;
      break;
    }
    cursor += part.text.length;
  }

  if (firstMatchOffset < 0 || firstMatchOffset < Math.floor(maxChars * 0.45)) {
    return `${sliceUtf16Safe(cleaned, 0, Math.max(12, maxChars - 3)).trim()}...`;
  }

  const lead = Math.floor(maxChars * 0.3);
  let start = Math.max(0, firstMatchOffset - lead);
  if (start > 0) {
    const spaceIdx = cleaned.indexOf(' ', start);
    if (spaceIdx > start && spaceIdx < firstMatchOffset) {
      start = spaceIdx + 1;
    }
  }
  const budget = Math.max(16, maxChars - (start > 0 ? 3 : 0) - 3);
  const end = Math.min(cleaned.length, start + budget);
  const middle = sliceUtf16Safe(cleaned, start, end).trim();
  const prefix = start > 0 ? '...' : '';
  const suffix = end < cleaned.length ? '...' : '';
  return `${prefix}${middle}${suffix}`;
}

/**
 * Splits a text snippet into Hermes-safe React Native `<Text>` highlight spans
 * (`{ text, matched }[]`) with zero raw HTML. Matches Vietnamese NFC/NFD/`đ` via `foldSearchWord`
 * and `splitMatchedSnippetParts`.
 */
export function buildHighlightedSnippetSpans(
  rawText: string,
  query: string,
  options?: { windowMaxChars?: number },
): MobileSnippetSpan[] {
  const cleaned = sanitizeHermesDisplayLine(rawText);
  if (cleaned.length === 0) return [];
  const windowed =
    options?.windowMaxChars !== undefined
      ? buildWindowedSnippet(cleaned, query, options.windowMaxChars)
      : cleaned;
  const cleanQuery = cleanMobileKnowledgeQuery(query);
  if (cleanQuery.length === 0) {
    return [{ text: windowed, matched: false }];
  }

  const parts = splitMatchedSnippetParts(windowed, cleanQuery);
  const hasMatch = parts.some((p) => p.mark);
  if (hasMatch) {
    return parts
      .filter((p) => p.text.length > 0)
      .map((p) => ({ text: p.text, matched: p.mark }));
  }

  // Substring fallback when a token matches mid-word after Vietnamese folding.
  const tokens = tokenizeQuery(cleanQuery);
  if (tokens.length === 0) return [{ text: windowed, matched: false }];

  // Build parallel folded-char -> original UTF-16 span map so highlighting stays exact under NFD/NFC.
  const units: Array<{ origStart: number; origEnd: number; folded: string }> = [];
  for (let i = 0; i < windowed.length; ) {
    const code = windowed.charCodeAt(i);
    let step = 1;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < windowed.length) {
      const next = windowed.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) step = 2;
    }
    const ch = windowed.slice(i, i + step);
    const folded = foldSearchWord(ch);
    units.push({ origStart: i, origEnd: i + step, folded });
    i += step;
  }

  let flatFolded = '';
  const charToUnitIdx: number[] = [];
  for (let uIdx = 0; uIdx < units.length; uIdx += 1) {
    const unit = units[uIdx];
    if (!unit) continue;
    for (let k = 0; k < unit.folded.length; k += 1) {
      flatFolded += unit.folded.charAt(k);
      charToUnitIdx.push(uIdx);
    }
  }

  const marks = new Uint8Array(windowed.length);
  let matchedAny = false;
  for (const tok of tokens) {
    let from = 0;
    while (from < flatFolded.length) {
      const idx = flatFolded.indexOf(tok, from);
      if (idx === -1) break;
      const startUnitIdx = charToUnitIdx[idx];
      const endUnitIdx = charToUnitIdx[idx + tok.length - 1];
      if (startUnitIdx !== undefined && endUnitIdx !== undefined) {
        const startUnit = units[startUnitIdx];
        const endUnit = units[endUnitIdx];
        if (startUnit && endUnit) {
          for (let pos = startUnit.origStart; pos < endUnit.origEnd; pos += 1) {
            marks[pos] = 1;
          }
          matchedAny = true;
        }
      }
      from = idx + tok.length;
    }
  }

  if (!matchedAny) {
    return [{ text: windowed, matched: false }];
  }

  const spans: MobileSnippetSpan[] = [];
  let runStart = 0;
  let runMatched = marks[0] === 1;
  for (let i = 1; i <= windowed.length; i += 1) {
    const curMatched = i < windowed.length ? marks[i] === 1 : !runMatched;
    if (i === windowed.length || curMatched !== runMatched) {
      spans.push({ text: windowed.slice(runStart, i), matched: runMatched });
      runStart = i;
      runMatched = curMatched;
    }
  }
  return spans;
}

/**
 * Converts meeting highlights + published transcript segments into cacheable `CachedMomentItem[]`.
 * Strictly enforces ADR-0047 by only reading `stage === 'published'` segments.
 */
export function buildCachedMomentItemsFromHighlights(input: {
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  highlights: readonly MeetingHighlight[];
  segments: readonly MeetingTranscriptSegment[];
  cachedAt: number;
}): CachedMomentItem[] {
  const meetingId = normalizeUuid(input.meetingId);
  if (!meetingId || !Array.isArray(input.highlights) || input.highlights.length === 0) {
    return [];
  }
  const published = input.segments.filter((s) => s.stage === 'published');
  const cleanTitle = sanitizeHermesDisplayLine(input.meetingTitle);
  const out: CachedMomentItem[] = [];

  for (const hl of input.highlights) {
    if (!hl || typeof hl !== 'object') continue;
    const matchedLines = linesOf(hl, published);
    const captionText = sanitizeHermesDisplayLine(
      matchedLines.map((l) => l.text).join(' '),
    );
    if (!captionText) continue;
    const firstSeg = matchedLines[0];
    const speaker = sanitizeHermesDisplayLine(
      firstSeg?.speakerLabel || hl.markedBy || '',
    );
    out.push({
      id: hl.id,
      source: 'highlight',
      category: 'important',
      meetingId,
      meetingTitle: cleanTitle,
      heldAt: input.heldAt,
      startSeconds: Math.max(0, Math.floor(hl.startSeconds)),
      endSeconds: Math.max(0, Math.floor(hl.endSeconds)),
      text: captionText,
      speakerOrAuthor: speaker,
      segmentId: firstSeg?.id ?? null,
      mine: hl.mine === true,
      cachedAt: input.cachedAt,
    });
  }
  return out;
}

/**
 * Converts recorder rough notes body into cacheable `CachedMomentItem[]` via the 5+1 marker parser.
 */
export function buildCachedMomentItemsFromNotes(input: {
  meetingId: string;
  meetingTitle: string;
  heldAt: string;
  notesBody: string;
  cachedAt: number;
}): CachedMomentItem[] {
  const meetingId = normalizeUuid(input.meetingId);
  if (!meetingId || typeof input.notesBody !== 'string' || input.notesBody.trim().length === 0) {
    return [];
  }
  const parsed = parseCanonicalMarkerLines(input.notesBody);
  const cleanTitle = sanitizeHermesDisplayLine(input.meetingTitle);
  return parsed.map((line) => ({
    id: `marker:${meetingId}:${line.lineIndex}:${line.startSeconds}`,
    source: 'marker',
    category: line.category,
    meetingId,
    meetingTitle: cleanTitle,
    heldAt: input.heldAt,
    startSeconds: line.startSeconds,
    endSeconds: null,
    text: line.text,
    speakerOrAuthor: '',
    segmentId: null,
    mine: true,
    cachedAt: input.cachedAt,
  }));
}

/**
 * Converts server `meetings.highlight.listReel` rows into cacheable `CachedMomentItem[]`.
 */
export function buildCachedMomentItemsFromReel(
  items: readonly OnlineReelSearchItem[],
  cachedAt: number,
): CachedMomentItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const out: CachedMomentItem[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const meetingId = normalizeUuid(item.meetingId);
    if (!meetingId) continue;
    const captions: readonly OnlineReelCaptionSegment[] = Array.isArray(item.captionSegments)
      ? item.captionSegments
      : [];
    const captionText = sanitizeHermesDisplayLine(
      captions.length > 0
        ? captions.map((c) => c.text).join(' ')
        : (item.quote ?? ''),
    );
    if (!captionText) continue;
    const speaker = sanitizeHermesDisplayLine(
      captions[0]?.speakerLabel ?? item.speakerLabel ?? '',
    );
    const heldAt =
      typeof item.meetingStartedAt === 'string' && item.meetingStartedAt.trim() !== ''
        ? item.meetingStartedAt
        : typeof item.heldAt === 'string'
          ? item.heldAt
          : '';
    out.push({
      id: item.highlightId,
      source: 'highlight',
      category: 'important',
      meetingId,
      meetingTitle: sanitizeHermesDisplayLine(item.meetingTitle),
      heldAt,
      startSeconds: Math.max(0, Math.floor(item.startSeconds)),
      endSeconds:
        typeof item.clipEndSeconds === 'number' && Number.isFinite(item.clipEndSeconds)
          ? Math.max(0, Math.floor(item.clipEndSeconds))
          : null,
      text: captionText,
      speakerOrAuthor: speaker,
      segmentId: null,
      mine: item.mine === true,
      cachedAt,
    });
  }
  return out;
}

function mapKnowledgeHitToInstantHit(
  hit: MobileKnowledgeHit,
  query: string,
): MobileInstantSearchHit {
  const sourceKind: MobileInstantSearchHitSource =
    hit.kind === 'quote'
      ? 'transcript'
      : hit.kind === 'decision'
        ? 'decision'
        : hit.kind === 'action'
          ? 'action'
          : 'meeting';
  const markerCategory: MobileMomentCategory | null =
    hit.kind === 'decision'
      ? 'decision'
      : hit.kind === 'action'
        ? 'action'
        : null;
  return {
    key: hit.key,
    sourceKind,
    markerCategory,
    origin: hit.origin,
    meetingId: hit.meetingId,
    meetingTitle: hit.meetingTitle,
    heldAt: hit.heldAt,
    text: hit.text,
    snippet: buildWindowedSnippet(hit.text, query),
    speakerOrOwner: hit.speakerOrOwner,
    segmentId: hit.segmentId,
    startSeconds: hit.startSeconds,
    isDraft: hit.isDraft,
    isPaymentPromise: hit.isPaymentPromise,
    promiseDates: hit.promiseDates,
    dueLabel: hit.dueLabel,
    overdue: hit.overdue,
    isLiveRecording: false,
    score: hit.score,
  };
}

function scoreMomentHit(
  text: string,
  meetingTitle: string,
  category: CachedMomentCategory,
  isPaymentPromise: boolean,
  tokens: readonly string[],
  foldedQuery: string,
): number {
  let score = category === 'decision' || category === 'pricing' ? 14 : 11;
  if (isPaymentPromise) score += 6;
  const foldedText = foldVietnameseForSearch(text);
  const foldedTitle = foldVietnameseForSearch(meetingTitle);
  if (foldedQuery.length > 0 && foldedText.includes(foldedQuery)) {
    score += 40;
  }
  const textWords = splitFoldedWords(foldedText);
  const titleWords = splitFoldedWords(foldedTitle);
  let matchedInText = 0;
  for (const tok of tokens) {
    if (textWords.some((w) => w.startsWith(tok)) || foldedText.includes(tok)) {
      matchedInText += 1;
      score += 8;
    } else if (titleWords.some((w) => w.startsWith(tok)) || foldedTitle.includes(tok)) {
      score += 4;
    }
  }
  if (tokens.length > 0 && matchedInText === tokens.length) {
    score += 15;
  }
  return score;
}

function safeHeldAtMs(heldAt: string): number {
  if (!heldAt) return 0;
  const parsed = Date.parse(heldAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sortInstantHits(hits: MobileInstantSearchHit[]): MobileInstantSearchHit[] {
  return hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dateDiff = safeHeldAtMs(b.heldAt) - safeHeldAtMs(a.heldAt);
    if (dateDiff !== 0) return dateDiff;
    return a.key.localeCompare(b.key);
  });
}

export interface OfflineInstantSearchInput {
  readonly query: string;
  readonly meetings: readonly MeetingListItem[];
  readonly cachedSnapshot: CachedMeetingsSnapshot | null;
  readonly momentsSnapshot: CachedMomentsSearchSnapshot | null;
  readonly liveNotesDraft?: PersistedLiveRecordingNotes | null;
  readonly expectedScope: {
    readonly serverUrl: string;
    readonly orgSlug: string;
    readonly userId: string | null;
  };
  readonly locale: Locale;
}

/**
 * Instant 100% offline search across:
 * 1. Cached meetings (`meetingsCache`: title, summary, published decisions & untainted actions),
 * 2. Cached moments & highlights (`momentsSearchCache`),
 * 3. Active/pending tenant-scoped offline live recording notes (`live-notes-offline-store`).
 */
export function searchOfflineInstantHits(
  input: OfflineInstantSearchInput,
): MobileInstantSearchHit[] {
  const cleanedQuery = cleanMobileKnowledgeQuery(input.query);
  const tokens = tokenizeQuery(cleanedQuery);
  if (tokens.length === 0) return [];

  const foldedQuery = foldVietnameseForSearch(cleanedQuery);
  const copy = getMobileInstantSearchCopy(input.locale);
  const hitsByKey = new Map<string, MobileInstantSearchHit>();

  // 1. Existing offline meeting knowledge search (strictly tenant-fenced + ADR-0047 safe).
  const baseOffline = searchOfflineMeetingKnowledge({
    query: cleanedQuery,
    meetings: input.meetings,
    cachedSnapshot: input.cachedSnapshot,
    expectedScope: input.expectedScope,
    locale: input.locale,
  });
  for (const hit of baseOffline) {
    hitsByKey.set(hit.key, mapKnowledgeHitToInstantHit(hit, cleanedQuery));
  }

  // 2. Tenant-scoped cached highlights & marked moments.
  const scopeValidMoments =
    input.momentsSnapshot &&
    input.expectedScope.serverUrl.trim().length > 0 &&
    input.expectedScope.orgSlug.trim().length > 0 &&
    typeof input.expectedScope.userId === 'string' &&
    input.expectedScope.userId.trim().length > 0 &&
    input.momentsSnapshot.serverUrl === input.expectedScope.serverUrl &&
    input.momentsSnapshot.orgSlug === input.expectedScope.orgSlug &&
    input.momentsSnapshot.userId === input.expectedScope.userId
      ? input.momentsSnapshot
      : null;

  if (scopeValidMoments) {
    for (const bucket of Object.values(scopeValidMoments.meetings)) {
      if (!bucket || !Array.isArray(bucket.items)) continue;
      for (const item of bucket.items) {
        const categoryLabel = copy.momentBadges[item.category];
        if (
          !matchesTokens(
            [item.text, item.meetingTitle, item.speakerOrAuthor, categoryLabel],
            tokens,
          )
        ) {
          continue;
        }
        const payment = detectMobilePaymentPromise(item.text);
        const key = `moment:${item.source}:${item.meetingId}:${item.id}`;
        const meetingTitle = item.meetingTitle || copy.untitledMeeting;
        hitsByKey.set(key, {
          key,
          sourceKind: 'moment',
          markerCategory: item.category,
          origin: 'offline',
          meetingId: item.meetingId,
          meetingTitle,
          heldAt: item.heldAt,
          text: item.text,
          snippet: buildWindowedSnippet(item.text, cleanedQuery),
          speakerOrOwner: item.speakerOrAuthor,
          segmentId: item.segmentId,
          startSeconds: item.startSeconds,
          isDraft: false,
          isPaymentPromise: payment.isPaymentPromise,
          promiseDates: payment.promiseDates,
          dueLabel: null,
          overdue: false,
          isLiveRecording: false,
          score: scoreMomentHit(
            item.text,
            meetingTitle,
            item.category,
            payment.isPaymentPromise,
            tokens,
            foldedQuery,
          ),
        });
      }
    }
  }

  // 3. Tenant-scoped active/pending offline live recording notes.
  const live = input.liveNotesDraft;
  if (live && typeof live === 'object') {
    const liveTitle =
      sanitizeHermesDisplayLine(live.title) || copy.liveRecordingFallbackTitle;
    const heldAt =
      typeof live.updatedAtMs === 'number' && Number.isFinite(live.updatedAtMs) && live.updatedAtMs > 0
        ? new Date(live.updatedAtMs).toISOString()
        : '';

    const canonicalLines: string[] = [];
    if (Array.isArray(live.pendingNotes)) {
      for (const note of live.pendingNotes) {
        if (!note || typeof note !== 'object') continue;
        canonicalLines.push(formatQuickNoteLine(note.elapsedSeconds, note.text));
      }
    }
    const parsedLive = parseCanonicalMarkerLines(canonicalLines.join('\n'));
    for (const marker of parsedLive) {
      const categoryLabel = copy.momentBadges[marker.category];
      if (!matchesTokens([marker.text, liveTitle, categoryLabel], tokens)) continue;
      const payment = detectMobilePaymentPromise(marker.text);
      const key = `live-moment:${live.startedAtMs}:${marker.lineIndex}:${marker.startSeconds}`;
      hitsByKey.set(key, {
        key,
        sourceKind: 'moment',
        markerCategory: marker.category,
        origin: 'offline',
        meetingId: '',
        meetingTitle: liveTitle,
        heldAt,
        text: marker.text,
        snippet: buildWindowedSnippet(marker.text, cleanedQuery),
        speakerOrOwner: copy.liveRecordingBadge,
        segmentId: null,
        startSeconds: marker.startSeconds,
        isDraft: false,
        isPaymentPromise: payment.isPaymentPromise,
        promiseDates: payment.promiseDates,
        dueLabel: null,
        overdue: false,
        isLiveRecording: true,
        score: scoreMomentHit(
          marker.text,
          liveTitle,
          marker.category,
          payment.isPaymentPromise,
          tokens,
          foldedQuery,
        ),
      });
    }

    const cleanDraft = sanitizeHermesDisplayLine(live.draftText);
    if (cleanDraft.length > 0 && matchesTokens([cleanDraft, liveTitle], tokens)) {
      const payment = detectMobilePaymentPromise(cleanDraft);
      const key = `live-draft:${live.startedAtMs}`;
      hitsByKey.set(key, {
        key,
        sourceKind: 'moment',
        markerCategory: 'important',
        origin: 'offline',
        meetingId: '',
        meetingTitle: liveTitle,
        heldAt,
        text: cleanDraft,
        snippet: buildWindowedSnippet(cleanDraft, cleanedQuery),
        speakerOrOwner: copy.liveRecordingBadge,
        segmentId: null,
        startSeconds: null,
        isDraft: false,
        isPaymentPromise: payment.isPaymentPromise,
        promiseDates: payment.promiseDates,
        dueLabel: null,
        overdue: false,
        isLiveRecording: true,
        score: scoreMomentHit(
          cleanDraft,
          liveTitle,
          'important',
          payment.isPaymentPromise,
          tokens,
          foldedQuery,
        ),
      });
    }
  }

  return sortInstantHits(Array.from(hitsByKey.values()));
}

export interface OnlineInstantSearchSources {
  readonly decisions?: readonly DecisionRegisterRow[] | null;
  readonly actions?: readonly OpenActionItemRow[] | null;
  readonly quotes?: readonly MeetingSearchHit[] | null;
  readonly reelItems?: readonly OnlineReelSearchItem[] | null;
  readonly recorderNotes?: readonly OnlineRecorderNoteSource[] | null;
}

/**
 * Merges bounded online submit responses (decisions, open actions, transcript quotes,
 * highlight reel items, and recorder rough notes markers) into `MobileInstantSearchHit[]`.
 */
export function buildOnlineInstantHits(
  sources: OnlineInstantSearchSources,
  query: string,
  locale: Locale,
): MobileInstantSearchHit[] {
  const cleanedQuery = cleanMobileKnowledgeQuery(query);
  const tokens = tokenizeQuery(cleanedQuery);
  const foldedQuery = foldVietnameseForSearch(cleanedQuery);
  const copy = getMobileInstantSearchCopy(locale);
  const hitsByKey = new Map<string, MobileInstantSearchHit>();

  const baseOnline = buildOnlineMobileKnowledgeHits(
    {
      decisions: sources.decisions,
      actions: sources.actions,
      quotes: sources.quotes,
    },
    cleanedQuery,
    locale,
  );
  for (const hit of baseOnline) {
    hitsByKey.set(hit.key, mapKnowledgeHitToInstantHit(hit, cleanedQuery));
  }

  if (Array.isArray(sources.reelItems) && tokens.length > 0) {
    for (const item of sources.reelItems.slice(0, INSTANT_SEARCH_ONLINE_REEL_LIMIT)) {
      if (!item || typeof item !== 'object') continue;
      const meetingId = normalizeUuid(item.meetingId);
      if (!meetingId) continue;
      const captions: readonly OnlineReelCaptionSegment[] = Array.isArray(item.captionSegments)
        ? item.captionSegments
        : [];
      const captionText = sanitizeHermesDisplayLine(
        captions.length > 0
          ? captions.map((c) => c.text).join(' ')
          : (item.quote ?? ''),
      );
      const meetingTitle =
        sanitizeHermesDisplayLine(item.meetingTitle) || copy.untitledMeeting;
      const speaker = sanitizeHermesDisplayLine(
        captions[0]?.speakerLabel ?? item.speakerLabel ?? '',
      );
      const heldAt =
        typeof item.meetingStartedAt === 'string' && item.meetingStartedAt.trim() !== ''
          ? item.meetingStartedAt
          : typeof item.heldAt === 'string'
            ? item.heldAt
            : '';
      if (
        !captionText ||
        !matchesTokens([captionText, meetingTitle, speaker, copy.momentBadges.important], tokens)
      ) {
        continue;
      }
      const payment = detectMobilePaymentPromise(captionText);
      const key = `moment:highlight:${meetingId}:${item.highlightId}`;
      hitsByKey.set(key, {
        key,
        sourceKind: 'moment',
        markerCategory: 'important',
        origin: 'online',
        meetingId,
        meetingTitle,
        heldAt,
        text: captionText,
        snippet: buildWindowedSnippet(captionText, cleanedQuery),
        speakerOrOwner: speaker,
        segmentId: null,
        startSeconds:
          typeof item.startSeconds === 'number' && Number.isFinite(item.startSeconds) && item.startSeconds >= 0
            ? Math.floor(item.startSeconds)
            : 0,
        isDraft: false,
        isPaymentPromise: payment.isPaymentPromise,
        promiseDates: payment.promiseDates,
        dueLabel: null,
        overdue: false,
        isLiveRecording: false,
        score: scoreMomentHit(
          captionText,
          meetingTitle,
          'important',
          payment.isPaymentPromise,
          tokens,
          foldedQuery,
        ),
      });
    }
  }

  if (Array.isArray(sources.recorderNotes) && tokens.length > 0) {
    for (const noteSource of sources.recorderNotes.slice(
      0,
      INSTANT_SEARCH_ONLINE_NOTES_MEETINGS_LIMIT,
    )) {
      if (!noteSource || typeof noteSource !== 'object') continue;
      const meetingId = normalizeUuid(noteSource.meetingId);
      if (!meetingId) continue;
      const meetingTitle =
        sanitizeHermesDisplayLine(noteSource.meetingTitle) || copy.untitledMeeting;
      const parsed = parseCanonicalMarkerLines(noteSource.body);
      for (const marker of parsed) {
        const categoryLabel = copy.momentBadges[marker.category];
        if (!matchesTokens([marker.text, meetingTitle, categoryLabel], tokens)) continue;
        const payment = detectMobilePaymentPromise(marker.text);
        const key = `moment:marker:${meetingId}:marker:${meetingId}:${marker.lineIndex}:${marker.startSeconds}`;
        hitsByKey.set(key, {
          key,
          sourceKind: 'moment',
          markerCategory: marker.category,
          origin: 'online',
          meetingId,
          meetingTitle,
          heldAt: noteSource.heldAt,
          text: marker.text,
          snippet: buildWindowedSnippet(marker.text, cleanedQuery),
          speakerOrOwner: '',
          segmentId: null,
          startSeconds: marker.startSeconds,
          isDraft: false,
          isPaymentPromise: payment.isPaymentPromise,
          promiseDates: payment.promiseDates,
          dueLabel: null,
          overdue: false,
          isLiveRecording: false,
          score: scoreMomentHit(
            marker.text,
            meetingTitle,
            marker.category,
            payment.isPaymentPromise,
            tokens,
            foldedQuery,
          ),
        });
      }
    }
  }

  return sortInstantHits(Array.from(hitsByKey.values()));
}

/**
 * Deduplicates and merges offline and online instant search hits (online overrides offline on same key).
 */
export function mergeInstantSearchHits(
  offlineHits: readonly MobileInstantSearchHit[],
  onlineHits: readonly MobileInstantSearchHit[],
): MobileInstantSearchHit[] {
  const byKey = new Map<string, MobileInstantSearchHit>();
  for (const hit of offlineHits) byKey.set(hit.key, hit);
  for (const hit of onlineHits) byKey.set(hit.key, hit);
  return sortInstantHits(Array.from(byKey.values()));
}

function matchesSourceTab(
  hit: MobileInstantSearchHit,
  sourceTab: MobileSearchSourceTab,
): boolean {
  if (sourceTab === 'all') return true;
  if (sourceTab === 'transcript') return hit.sourceKind === 'transcript';
  if (sourceTab === 'moments') {
    return (
      hit.sourceKind === 'moment' ||
      hit.sourceKind === 'decision' ||
      hit.sourceKind === 'action'
    );
  }
  return hit.sourceKind === 'meeting';
}

function matchesMarkerFilter(
  hit: MobileInstantSearchHit,
  markerFilter: MobileMarkerFilterChip,
): boolean {
  if (markerFilter === 'all') return true;
  if (hit.markerCategory === markerFilter) return true;
  if (markerFilter === 'decision' && hit.sourceKind === 'decision') return true;
  if (markerFilter === 'action' && hit.sourceKind === 'action') return true;
  return false;
}

/**
 * Filters unified hits by both the selected marker-kind chip and source tab.
 */
export function filterInstantSearchHits(
  hits: readonly MobileInstantSearchHit[],
  filters: {
    readonly markerFilter: MobileMarkerFilterChip;
    readonly sourceTab: MobileSearchSourceTab;
  },
): MobileInstantSearchHit[] {
  return hits.filter(
    (hit) =>
      matchesSourceTab(hit, filters.sourceTab) &&
      matchesMarkerFilter(hit, filters.markerFilter),
  );
}

/**
 * Computes counts for all marker chips, source tabs, and distinct meetings in a single O(N) pass.
 */
export function summarizeInstantSearchHits(
  hits: readonly MobileInstantSearchHit[],
): MobileInstantSearchCounts {
  const markers: Record<MobileMarkerFilterChip, number> = {
    all: 0,
    decision: 0,
    pricing: 0,
    action: 0,
    risk: 0,
    question: 0,
  };
  const sources: Record<MobileSearchSourceTab, number> = {
    all: 0,
    transcript: 0,
    moments: 0,
    meetings: 0,
  };
  const meetings = new Set<string>();

  for (const hit of hits) {
    markers.all += 1;
    sources.all += 1;
    if (hit.meetingId.length > 0) meetings.add(hit.meetingId);

    if (hit.sourceKind === 'transcript') sources.transcript += 1;
    else if (hit.sourceKind === 'meeting') sources.meetings += 1;
    else sources.moments += 1;

    if (hit.markerCategory === 'decision' || hit.sourceKind === 'decision') markers.decision += 1;
    else if (hit.markerCategory === 'pricing') markers.pricing += 1;
    else if (hit.markerCategory === 'action' || hit.sourceKind === 'action') markers.action += 1;
    else if (hit.markerCategory === 'risk') markers.risk += 1;
    else if (hit.markerCategory === 'question') markers.question += 1;
  }

  return {
    total: hits.length,
    meetingCount: meetings.size,
    markers,
    sources,
  };
}

export interface InitialSeekJumpTarget {
  readonly shouldOpenTranscript: boolean;
  readonly segmentId: string | null;
  readonly targetSeconds: number | null;
}

/**
 * Resolves the transcript segment and target audio second when opening `MeetingDetailScreen`
 * from an instant-search hit (`initialSegmentId` and/or `initialSeekSeconds`).
 */
export function resolveInitialSeekJumpTarget(input: {
  readonly initialSegmentId?: string | null;
  readonly initialSeekSeconds?: number | null;
  readonly segments: readonly Pick<MeetingTranscriptSegment, 'id' | 'startSeconds' | 'endSeconds'>[];
}): InitialSeekJumpTarget {
  const validSegId = normalizeUuid(input.initialSegmentId);
  const validSeekSeconds =
    typeof input.initialSeekSeconds === 'number' &&
    Number.isFinite(input.initialSeekSeconds) &&
    input.initialSeekSeconds >= 0
      ? Math.min(input.initialSeekSeconds, MAX_TIMESTAMP_SECONDS)
      : null;

  const shouldOpenTranscript = validSegId !== null || validSeekSeconds !== null;
  if (!shouldOpenTranscript) {
    return { shouldOpenTranscript: false, segmentId: null, targetSeconds: null };
  }

  if (validSegId !== null) {
    const matched = input.segments.find((s) => s.id.toLowerCase() === validSegId);
    if (matched) {
      return {
        shouldOpenTranscript: true,
        segmentId: matched.id,
        targetSeconds: validSeekSeconds ?? Math.max(0, matched.startSeconds),
      };
    }
  }

  if (validSeekSeconds !== null && input.segments.length > 0) {
    if (Number.isInteger(validSeekSeconds)) {
      const chapterIdx = findChapterTranscriptSegmentIndex(input.segments, validSeekSeconds);
      const chapterSeg = chapterIdx >= 0 ? input.segments[chapterIdx] : undefined;
      if (chapterSeg) {
        return {
          shouldOpenTranscript: true,
          segmentId: chapterSeg.id,
          targetSeconds: validSeekSeconds,
        };
      }
    }
    const activeIdx = findActiveSegmentIndex(input.segments, validSeekSeconds);
    const activeSeg = activeIdx >= 0 ? input.segments[activeIdx] : undefined;
    if (activeSeg) {
      return {
        shouldOpenTranscript: true,
        segmentId: activeSeg.id,
        targetSeconds: validSeekSeconds,
      };
    }
    // Nearest segment fallback when seek timestamp precedes the first segment or falls in a gap.
    let bestSeg = input.segments[0] ?? null;
    let bestDist = bestSeg ? Math.abs(bestSeg.startSeconds - validSeekSeconds) : Infinity;
    for (let i = 1; i < input.segments.length; i += 1) {
      const candidate = input.segments[i];
      if (!candidate) continue;
      const dist = Math.abs(candidate.startSeconds - validSeekSeconds);
      if (dist < bestDist) {
        bestDist = dist;
        bestSeg = candidate;
      }
    }
    return {
      shouldOpenTranscript: true,
      segmentId: bestSeg?.id ?? null,
      targetSeconds: validSeekSeconds,
    };
  }

  return {
    shouldOpenTranscript: true,
    segmentId: null,
    targetSeconds: validSeekSeconds,
  };
}
