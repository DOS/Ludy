// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure helpers for the Notes Authoring, Notes-to-Minutes, Transcript Import,
// Word (.docx) Export, and Open Actions Focus workbench (#9880).
// Works 100% with AI off, strips control/bidi characters while preserving newlines,
// never exposes raw internal UUIDs, and reuses copyTextWithFallback for clipboard writes.
import {
  NOTES_BODY_MAX,
  type NotesMinutesAnswer,
  type NotesPreview,
  type OpenFocusAnswer,
  type OpenFocusAsk,
  type OpenFocusPick,
} from '@ludy/kernel-contract';
import { copyTextWithFallback } from './project-calendar-ics.ts';
import type { PickedTranscriptFile } from './transcript-file.ts';

export const NOTES_CHAR_WARNING_RATIO = 0.85;

export type NotesBudgetTone = 'normal' | 'warning' | 'limit';

export interface NotesCharBudget {
  used: number;
  max: number;
  remaining: number;
  percent: number;
  nearLimit: boolean;
  atLimit: boolean;
  tone: NotesBudgetTone;
}

export const NOTES_PREVIEW_FILTERS = ['all', 'own', 'added'] as const;
export type NotesPreviewFilter = (typeof NOTES_PREVIEW_FILTERS)[number];

export interface NotesPreviewCounts {
  all: number;
  own: number;
  added: number;
}

export interface NotesMinutesSummaryCounts {
  hasSummary: boolean;
  decisions: number;
  items: number;
  totalSections: number;
}

export const OPEN_FOCUS_FILTERS = ['all', 'overdue', 'unassigned'] as const;
export type OpenFocusFilter = (typeof OPEN_FOCUS_FILTERS)[number];

export interface OpenFocusFilterCounts {
  all: number;
  overdue: number;
  unassigned: number;
}

export interface TranscriptFilePreview {
  name: string;
  formatLabel: string;
  sizeLabel: string;
  linesCount: number;
  previewLines: string[];
  truncated: boolean;
}

const UUID_BODY = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_EXACT_RE = new RegExp(`^${UUID_BODY}$`, 'i');
const UUID_TEST_RE = new RegExp(`(?<![0-9a-f])${UUID_BODY}(?![0-9a-f])`, 'i');
const UUID_GLOBAL_RE = new RegExp(
  `\\(\\s*${UUID_BODY}\\s*\\)|(?<![0-9a-f])${UUID_BODY}(?![0-9a-f])`,
  'gi',
);
const UNSAFE_FORMAT_RE = /\p{Cf}/u;
const WHITESPACE_CHAR_RE = /\s/u;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_CLOCK_SECONDS = 99 * 3600 + 59 * 60 + 59;
const DEFAULT_PREVIEW_MAX_LINES = 2;
const DEFAULT_PREVIEW_MAX_CHARS = 140;
const TEXT_ENCODER = new TextEncoder();

function isUnsafeCodePoint(code: number, ch?: string): boolean {
  if (code >= 0x20 && code <= 0x7e) return false;
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return true;
  if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code === 0x034f || (code >= 0xe0000 && code <= 0xe007f)) return true;
  return UNSAFE_FORMAT_RE.test(ch ?? String.fromCodePoint(code));
}

/**
 * Strips Unicode control/format/invisible characters, lone UTF-16 surrogates, and bidi controls,
 * normalizes Unicode line breaks (CR/LF, NEL, LS, PS) while optionally preserving newlines,
 * and normalizes text to NFC.
 */
export function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  if (typeof value !== 'string' || value === '') return '';
  const normalizedBreaks = preserveNewline
    ? value.replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
    : value.replace(/\r\n?|\n|\u0085|\u2028|\u2029/g, ' ');
  let out = '';
  for (const ch of normalizedBreaks) {
    if (preserveNewline && ch === '\n') {
      out += '\n';
      continue;
    }
    if (ch === '\t') {
      out += ' ';
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (!isUnsafeCodePoint(code, ch)) {
      out += ch;
    }
  }
  return out.normalize('NFC');
}

/** Sanitizes a single-line plain-text value for copy or preview output. */
export function sanitizeWorkbenchInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes a multiline plain-text value while preserving line breaks. */
export function sanitizeWorkbenchMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value, true);
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[\p{Zs}\t]+$/gu, ''))
    .join('\n')
    .trim();
}

function isRawUuid(value: string): boolean {
  return UUID_EXACT_RE.test(stripUnsafeChars(value, false).trim());
}

function stripEmbeddedUuids(value: string): string {
  let next = stripUnsafeChars(value, false);
  while (UUID_TEST_RE.test(next)) {
    const replaced = next.replace(UUID_GLOBAL_RE, '');
    if (replaced === next) break;
    next = replaced;
  }
  return next.replace(/\s+/gu, ' ').trim();
}

function scrubInlineText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripEmbeddedUuids(value);
}

function stripEmbeddedUuidsMultiline(value: string | null | undefined): string {
  const cleaned = sanitizeWorkbenchMultiline(value);
  if (cleaned === '') return '';
  return cleaned
    .split('\n')
    .map((line) => {
      if (!UUID_TEST_RE.test(line)) return line;
      const indent = /^[ ]*/.exec(line)?.[0] ?? '';
      let rest = line.slice(indent.length);
      while (UUID_TEST_RE.test(rest)) {
        const replaced = rest.replace(UUID_GLOBAL_RE, '');
        if (replaced === rest) break;
        rest = replaced;
      }
      const compact = rest.replace(/[\p{Zs}\t]{2,}/gu, ' ').trim();
      return compact === '' ? '' : `${indent}${compact}`;
    })
    .join('\n')
    .trim();
}

function safeOwnerLabel(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  if (isRawUuid(value)) return '';
  return stripEmbeddedUuids(value);
}

function normalizeClockSeconds(seconds: number): number | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  return Math.min(MAX_CLOCK_SECONDS, Math.floor(seconds));
}

function formatClockFallback(seconds: number): string {
  const safe = normalizeClockSeconds(seconds) ?? 0;
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function safeFormatClock(seconds: number, formatClock?: ((seconds: number) => string) | undefined): string {
  const safeSeconds = normalizeClockSeconds(seconds) ?? 0;
  if (typeof formatClock === 'function') {
    try {
      const raw = formatClock(safeSeconds);
      if (typeof raw === 'string') {
        const clean = scrubInlineText(raw);
        if (clean !== '') return clean;
      }
    } catch {
      // Fall back to deterministic clock formatter.
    }
  }
  return formatClockFallback(safeSeconds);
}

function safeSectionHeading(
  key: string | null,
  sectionHeadingOf?: ((key: string) => string) | undefined,
): string {
  if (typeof key !== 'string' || typeof sectionHeadingOf !== 'function') return '';
  try {
    const raw = sectionHeadingOf(key);
    if (typeof raw === 'string') return scrubInlineText(raw);
  } catch {
    // Fall back to sanitized section key label.
  }
  return scrubInlineText(key);
}

function safeCiteLine(noteLine: number, citeLine?: ((line: number) => string) | undefined): string {
  if (typeof citeLine !== 'function') return '';
  if (typeof noteLine !== 'number' || !Number.isFinite(noteLine) || noteLine < 1) return '';
  const safeLine = Math.min(Number.MAX_SAFE_INTEGER, Math.floor(noteLine));
  try {
    const raw = citeLine(safeLine);
    return typeof raw === 'string' ? scrubInlineText(raw) : '';
  } catch {
    return '';
  }
}

function normalizeValidIsoDay(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const clean = sanitizeWorkbenchInline(value);
  const match = ISO_DAY_RE.exec(clean);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return clean;
}

function safeFormatDate(isoDay: string, formatDate?: ((iso: string) => string) | undefined): string {
  if (typeof formatDate === 'function') {
    try {
      const raw = formatDate(isoDay);
      if (typeof raw === 'string') {
        const clean = scrubInlineText(raw);
        if (clean !== '' && clean !== 'Invalid Date') return clean;
      }
    } catch {
      // Fall back to validated ISO day string.
    }
  }
  return isoDay;
}

function safeLabelCallback(value: string, labelFn?: ((arg: string) => string) | undefined): string {
  if (typeof labelFn !== 'function') return value;
  try {
    const raw = labelFn(value);
    return typeof raw === 'string' ? scrubInlineText(raw) : value;
  } catch {
    return value;
  }
}

function normalizeOptionalCanonicalId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const clean = sanitizeWorkbenchInline(value).toLowerCase();
  return clean === '' ? null : clean;
}

function clipCodePoints(value: string, maxChars: number): { text: string; clipped: boolean } {
  const safeMax = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : DEFAULT_PREVIEW_MAX_CHARS;
  const chars = Array.from(value);
  if (chars.length <= safeMax) return { text: value, clipped: false };
  const kept = Math.max(1, safeMax - 3);
  return { text: `${chars.slice(0, kept).join('').trimEnd()}...`, clipped: true };
}

/** Copies sanitized plain text via the shared clipboard helper; returns false when nothing is copyable or copying fails. */
export async function copyWorkbenchText(
  text: string,
  copyFn: (value: string) => Promise<boolean> = copyTextWithFallback,
): Promise<boolean> {
  const clean = stripEmbeddedUuidsMultiline(text);
  if (clean === '') return false;
  if (typeof copyFn !== 'function') return false;
  try {
    return (await copyFn(clean)) === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. MeetingNotes authoring & preview helpers
// ---------------------------------------------------------------------------

/** Computes live Unicode code-point usage against NOTES_BODY_MAX with >= 85% warning threshold. */
export function getNotesCharBudget(text: string, max: number = NOTES_BODY_MAX): NotesCharBudget {
  const safeText = typeof text === 'string' ? text : '';
  const safeMax =
    typeof max === 'number' && Number.isFinite(max)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(max)))
      : NOTES_BODY_MAX;
  const used = Array.from(safeText).length;
  const remaining = Math.max(0, safeMax - used);
  const ratio = used / safeMax;
  const percent = Math.min(100, Math.max(0, Math.round(ratio * 100)));
  const atLimit = used >= safeMax;
  const nearLimit = ratio >= NOTES_CHAR_WARNING_RATIO;
  const tone: NotesBudgetTone = atLimit ? 'limit' : nearLimit ? 'warning' : 'normal';
  return { used, max: safeMax, remaining, percent, nearLimit, atLimit, tone };
}

/** Counts total, recorder-own, and expanded-added lines across preview sections in one pass. */
export function countNotesPreviewLines(
  sections: readonly NotesPreview['enhanced']['sections'][number][],
): NotesPreviewCounts {
  let own = 0;
  let added = 0;
  for (const section of sections) {
    for (const line of section.lines) {
      if (line.own) own += 1;
      else added += 1;
    }
  }
  return { all: own + added, own, added };
}

/** Filters enhanced notes preview sections by all / own / added, omitting sections with zero matching lines. */
export function filterNotesPreviewSections(
  sections: readonly NotesPreview['enhanced']['sections'][number][],
  filter: NotesPreviewFilter,
): Array<NotesPreview['enhanced']['sections'][number]> {
  if (filter !== 'own' && filter !== 'added') return [...sections];
  const wantOwn = filter === 'own';
  const out: Array<NotesPreview['enhanced']['sections'][number]> = [];
  for (const section of sections) {
    const lines = section.lines.filter((line) => line.own === wantOwn);
    if (lines.length > 0) {
      out.push({ key: section.key, lines });
    }
  }
  return out;
}

/** Formats recorder rough notes as clean multiline plain text without control, bidi, or raw UUID values. */
export function formatNotesPlainText(text: string): string {
  return stripEmbeddedUuidsMultiline(text);
}

export interface FormatNotesPreviewOptions {
  filter?: NotesPreviewFilter | undefined;
  sectionHeadingOf?: ((key: string) => string) | undefined;
  addedTag?: string | undefined;
  formatClock?: ((seconds: number) => string) | undefined;
}

/** Formats filtered enhanced notes preview sections into copy-safe plain text with zero internal UUIDs. */
export function formatNotesPreviewPlainText(
  sections: readonly NotesPreview['enhanced']['sections'][number][],
  options: FormatNotesPreviewOptions = {},
): string {
  const filter = options.filter ?? 'all';
  const addedTag = scrubInlineText(options.addedTag);
  const filtered = filterNotesPreviewSections(sections, filter);
  const blocks: string[] = [];

  for (const section of filtered) {
    const itemLines: string[] = [];
    for (const line of section.lines) {
      const cleanLine = scrubInlineText(line.text);
      if (cleanLine === '') continue;
      if (line.own) {
        itemLines.push(`- ${cleanLine}`);
      } else {
        const meta: string[] = [];
        if (addedTag !== '') meta.push(addedTag);
        if (line.seconds !== null) {
          const validSeconds = normalizeClockSeconds(line.seconds);
          if (validSeconds !== null) {
            meta.push(safeFormatClock(validSeconds, options.formatClock));
          }
        }
        itemLines.push(meta.length > 0 ? `- [${meta.join(' · ')}] ${cleanLine}` : `- ${cleanLine}`);
      }
    }
    if (itemLines.length === 0) continue;
    const heading = safeSectionHeading(section.key, options.sectionHeadingOf);
    blocks.push(heading !== '' ? `${heading}\n${itemLines.join('\n')}` : itemLines.join('\n'));
  }

  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 2. MeetingNotesMinutes helpers
// ---------------------------------------------------------------------------

/** Summarizes the drafted minutes sections deterministically (summary, decisions, action items). */
export function summarizeNotesMinutesDraft(
  answer: Pick<NotesMinutesAnswer, 'summary' | 'decisions' | 'items'>,
): NotesMinutesSummaryCounts {
  const hasSummary = stripEmbeddedUuidsMultiline(answer.summary) !== '';
  let decisions = 0;
  for (const decision of answer.decisions) {
    if (scrubInlineText(decision.text) !== '') decisions += 1;
  }
  let items = 0;
  for (const item of answer.items) {
    if (scrubInlineText(item.title) !== '') items += 1;
  }
  const totalSections = (hasSummary ? 1 : 0) + (decisions > 0 ? 1 : 0) + (items > 0 ? 1 : 0);
  return { hasSummary, decisions, items, totalSections };
}

export interface FormatNotesMinutesOptions {
  summaryHeading: string;
  decisionsHeading: string;
  itemsHeading: string;
  unassignedLabel: string;
  citeLine?: ((line: number) => string) | undefined;
}

/** Formats a notes-to-minutes draft preview into control/bidi-safe plain text with zero internal IDs. */
export function formatNotesMinutesPlainText(
  answer: Pick<NotesMinutesAnswer, 'summary' | 'decisions' | 'items'>,
  options: FormatNotesMinutesOptions,
): string {
  const blocks: string[] = [];
  const summaryHeading = scrubInlineText(options.summaryHeading);
  const decisionsHeading = scrubInlineText(options.decisionsHeading);
  const itemsHeading = scrubInlineText(options.itemsHeading);
  const unassignedLabel = scrubInlineText(options.unassignedLabel);

  const cleanSummary = stripEmbeddedUuidsMultiline(answer.summary);
  if (cleanSummary !== '') {
    blocks.push(summaryHeading !== '' ? `${summaryHeading}\n${cleanSummary}` : cleanSummary);
  }

  const decisionLines: string[] = [];
  for (const decision of answer.decisions) {
    const text = scrubInlineText(decision.text);
    if (text === '') continue;
    const cite = safeCiteLine(decision.noteLine, options.citeLine);
    decisionLines.push(cite !== '' ? `- ${text} (${cite})` : `- ${text}`);
  }
  if (decisionLines.length > 0) {
    blocks.push(
      decisionsHeading !== '' ? `${decisionsHeading}\n${decisionLines.join('\n')}` : decisionLines.join('\n'),
    );
  }

  const itemLines: string[] = [];
  for (const item of answer.items) {
    const title = scrubInlineText(item.title);
    if (title === '') continue;
    const meta: string[] = [];
    const owner = safeOwnerLabel(item.who);
    if (owner !== '') meta.push(owner);
    else if (unassignedLabel !== '') meta.push(unassignedLabel);
    const when = scrubInlineText(item.when);
    if (when !== '') meta.push(when);
    const cite = safeCiteLine(item.noteLine, options.citeLine);
    if (cite !== '') meta.push(cite);
    itemLines.push(meta.length > 0 ? `- [ ] ${title} (${meta.join(' · ')})` : `- [ ] ${title}`);
  }
  if (itemLines.length > 0) {
    blocks.push(itemsHeading !== '' ? `${itemsHeading}\n${itemLines.join('\n')}` : itemLines.join('\n'));
  }

  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// 3. MeetingOpenFocus helpers
// ---------------------------------------------------------------------------

/** Produces a canonical key for slug + OpenFocusAsk filters independent of property order, casing, or NFD/NFC form. */
export function canonicalOpenFocusAskKey(slug: string, ask: OpenFocusAsk): string {
  return JSON.stringify([
    sanitizeWorkbenchInline(slug).toLowerCase(),
    normalizeOptionalCanonicalId(ask.partyId),
    normalizeOptionalCanonicalId(ask.dealId),
    normalizeOptionalCanonicalId(ask.projectId),
    normalizeOptionalCanonicalId(ask.ownerScope),
    ask.overdueOnly === true,
    sanitizeWorkbenchInline(ask.q),
  ]);
}

/** Counts total, overdue, and unassigned picks in one pass. */
export function countOpenFocusPicks(picks: readonly OpenFocusPick[]): OpenFocusFilterCounts {
  let overdue = 0;
  let unassigned = 0;
  for (const pick of picks) {
    if (pick.overdue) overdue += 1;
    if (!pick.assigned) unassigned += 1;
  }
  return { all: picks.length, overdue, unassigned };
}

/** Filters Top-5 focus picks by all / overdue / unassigned, defaulting unknown filter values to all. */
export function filterOpenFocusPicks(
  picks: readonly OpenFocusPick[],
  filter: OpenFocusFilter,
): OpenFocusPick[] {
  if (filter === 'overdue') return picks.filter((pick) => pick.overdue);
  if (filter === 'unassigned') return picks.filter((pick) => !pick.assigned);
  return [...picks];
}

export interface FormatOpenFocusChecklistOptions {
  filter?: OpenFocusFilter | undefined;
  heading: string;
  overdueLabel: string;
  unassignedLabel: string;
  dueLabel: (date: string) => string;
  meetingLabel: (title: string) => string;
  formatDate?: ((iso: string) => string) | undefined;
}

/**
 * Formats the daily Top-5 Open Actions focus checklist as control/bidi-safe plain text.
 * Works identically for both `by: 'vy'` and AI-off `by: 'rules'` answers and omits internal IDs.
 */
export function formatOpenFocusChecklistPlainText(
  answer: OpenFocusAnswer,
  options: FormatOpenFocusChecklistOptions,
): string {
  const visible = filterOpenFocusPicks(answer.picks, options.filter ?? 'all');
  if (visible.length === 0) return '';

  const lines: string[] = [];
  const heading = scrubInlineText(options.heading);
  if (heading !== '') lines.push(heading);

  const overdueLabel = scrubInlineText(options.overdueLabel);
  const unassignedLabel = scrubInlineText(options.unassignedLabel);

  let rowNumber = 0;
  for (const pick of visible) {
    const title = scrubInlineText(pick.title);
    if (title === '') continue;
    rowNumber += 1;
    const meta: string[] = [];
    if (pick.overdue && overdueLabel !== '') meta.push(overdueLabel);
    const validDate = normalizeValidIsoDay(pick.whenDate);
    if (validDate !== null) {
      const formattedDate = safeFormatDate(validDate, options.formatDate);
      const due = safeLabelCallback(formattedDate, options.dueLabel);
      if (due !== '') meta.push(due);
    }
    if (!pick.assigned && unassignedLabel !== '') meta.push(unassignedLabel);
    const meetingTitle = scrubInlineText(pick.meetingTitle);
    if (meetingTitle !== '') {
      const meeting = safeLabelCallback(meetingTitle, options.meetingLabel);
      if (meeting !== '') meta.push(meeting);
    }
    const rowLine =
      meta.length > 0 ? `${rowNumber}. [ ] ${title} (${meta.join(' · ')})` : `${rowNumber}. [ ] ${title}`;
    lines.push(rowLine);
    if (pick.reason !== null) {
      const reason = scrubInlineText(pick.reason);
      if (reason !== '') lines.push(`   ${reason}`);
    }
  }

  if (heading !== '' && lines.length <= 1) return '';
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 4. TranscriptAttach metadata & safe 2-line preview helpers
// ---------------------------------------------------------------------------

/** Formats a byte count into a deterministic compact size label (B / KB / MB). */
export function formatFileSizeLabel(bytes: number): string {
  const safe = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
  if (safe < 1024) return `${safe} B`;
  const kb = safe / 1024;
  if (kb < 1024) {
    const rounded = Math.round(kb * 10) / 10;
    if (rounded < 1024) {
      return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} KB`;
    }
  }
  const mb = kb / 1024;
  const rounded = Math.round(mb * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1)} MB`;
}

function hasVisibleInlineChar(rawLine: string): boolean {
  for (const ch of rawLine) {
    if (WHITESPACE_CHAR_RE.test(ch)) continue;
    const code = ch.codePointAt(0) ?? 0;
    if (!isUnsafeCodePoint(code, ch)) return true;
  }
  return false;
}

/** Extracts up to `maxLines` sanitized non-empty preview lines from transcript text. */
export function extractTranscriptPreviewLines(
  text: string,
  maxLines = DEFAULT_PREVIEW_MAX_LINES,
  maxLineChars = DEFAULT_PREVIEW_MAX_CHARS,
  stopAfterTruncated = false,
): { lines: string[]; totalNonEmptyLines: number; truncated: boolean } {
  if (typeof text !== 'string' || text === '') {
    return { lines: [], totalNonEmptyLines: 0, truncated: false };
  }
  const safeMaxLines =
    typeof maxLines === 'number' && Number.isFinite(maxLines)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(maxLines)))
      : DEFAULT_PREVIEW_MAX_LINES;
  const safeMaxChars =
    typeof maxLineChars === 'number' && Number.isFinite(maxLineChars)
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(16, Math.floor(maxLineChars)))
      : DEFAULT_PREVIEW_MAX_CHARS;
  const preview: string[] = [];
  let totalNonEmptyLines = 0;
  let anyClipped = false;

  const normalized = text.replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n');
  let pos = 0;
  const len = normalized.length;
  while (pos <= len) {
    const nextNl = normalized.indexOf('\n', pos);
    const end = nextNl === -1 ? len : nextNl;
    const rawLine = normalized.slice(pos, end);
    pos = nextNl === -1 ? len + 1 : end + 1;

    if (preview.length < safeMaxLines) {
      const clean = sanitizeWorkbenchInline(rawLine);
      if (clean === '') continue;
      totalNonEmptyLines += 1;
      const clipped = clipCodePoints(clean, safeMaxChars);
      preview.push(clipped.text);
      if (clipped.clipped) anyClipped = true;
    } else if (hasVisibleInlineChar(rawLine)) {
      totalNonEmptyLines += 1;
      if (stopAfterTruncated) break;
    }
  }

  return {
    lines: preview,
    totalNonEmptyLines,
    truncated: totalNonEmptyLines > safeMaxLines || anyClipped,
  };
}

function resolveTranscriptFormatLabel(name: string, fallbackFormat: string): string {
  const extMatch = /\.([a-z0-9]+)$/i.exec(name.trim());
  const ext = extMatch?.[1]?.toLowerCase();
  if (ext === 'docx' || ext === 'pdf' || ext === 'vtt' || ext === 'srt' || ext === 'txt') {
    return ext.toUpperCase();
  }
  return fallbackFormat.toUpperCase();
}

/** Builds safe file metadata and first-2-lines preview for a parsed transcript file before attach. */
export function buildTranscriptFileSummary(
  file: PickedTranscriptFile,
  rawFileBytes?: number | null,
): TranscriptFilePreview {
  const safeFormat = sanitizeWorkbenchInline(file.format) || 'txt';
  const cleanName = sanitizeWorkbenchInline(file.name) || `transcript.${safeFormat}`;
  const formatLabel = resolveTranscriptFormatLabel(cleanName, safeFormat);
  const safeText = typeof file.text === 'string' ? file.text : '';
  const bytes =
    typeof rawFileBytes === 'number' && Number.isFinite(rawFileBytes) && rawFileBytes >= 0
      ? rawFileBytes
      : TEXT_ENCODER.encode(safeText).byteLength;
  const linesCount =
    typeof file.count === 'number' && Number.isFinite(file.count) && file.count > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(file.count))
      : 0;
  const preview = extractTranscriptPreviewLines(safeText, DEFAULT_PREVIEW_MAX_LINES, DEFAULT_PREVIEW_MAX_CHARS, true);
  return {
    name: cleanName,
    formatLabel,
    sizeLabel: formatFileSizeLabel(bytes),
    linesCount,
    previewLines: preview.lines,
    truncated: preview.truncated,
  };
}
