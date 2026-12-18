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

const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

function isUnsafeCodePoint(code: number): boolean {
  const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
  const isBidi =
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069);
  return isControl || isBidi;
}

/** Strips ASCII/C1 control characters and Unicode bidi controls while optionally preserving newlines. */
export function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (preserveNewline && ch === '\n') {
      out += '\n';
      continue;
    }
    if (ch === '\t' || (!preserveNewline && (ch === '\n' || ch === '\r'))) {
      out += ' ';
      continue;
    }
    if (!isUnsafeCodePoint(code)) {
      out += ch;
    }
  }
  return out;
}

/** Sanitizes a single-line plain-text value for copy or preview output. */
export function sanitizeWorkbenchInline(value: string | null | undefined): string {
  if (!value) return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes a multiline plain-text value while preserving line breaks. */
export function sanitizeWorkbenchMultiline(value: string | null | undefined): string {
  if (!value) return '';
  const normalized = value.replace(/\r\n?/g, '\n');
  const cleaned = stripUnsafeChars(normalized, true);
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim();
}

function isRawUuid(value: string): boolean {
  return UUID_EXACT_RE.test(value.trim());
}

function stripEmbeddedUuids(value: string): string {
  return value.replace(UUID_GLOBAL_RE, '').replace(/\s{2,}/gu, ' ').trim();
}

function safeOwnerLabel(value: string | null | undefined): string {
  const clean = sanitizeWorkbenchInline(value);
  if (clean === '' || isRawUuid(clean)) return '';
  return stripEmbeddedUuids(clean);
}

function formatClockFallback(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = safe % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function clipCodePoints(value: string, maxChars: number): { text: string; clipped: boolean } {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return { text: value, clipped: false };
  const kept = Math.max(1, maxChars - 3);
  return { text: `${chars.slice(0, kept).join('').trimEnd()}...`, clipped: true };
}

/** Copies sanitized plain text via the shared clipboard helper; returns false when nothing is copyable. */
export async function copyWorkbenchText(
  text: string,
  copyFn: (value: string) => Promise<boolean> = copyTextWithFallback,
): Promise<boolean> {
  const clean = sanitizeWorkbenchMultiline(text);
  if (clean === '') return false;
  return copyFn(clean);
}

// ---------------------------------------------------------------------------
// 1. MeetingNotes authoring & preview helpers
// ---------------------------------------------------------------------------

/** Computes live Unicode code-point usage against NOTES_BODY_MAX with >= 85% warning threshold. */
export function getNotesCharBudget(text: string, max: number = NOTES_BODY_MAX): NotesCharBudget {
  const safeMax = Math.max(1, Math.floor(max));
  const used = Array.from(text).length;
  const remaining = Math.max(0, safeMax - used);
  const ratio = used / safeMax;
  const percent = Math.min(100, Math.round(ratio * 100));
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
  if (filter === 'all') return [...sections];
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

/** Formats recorder rough notes as clean multiline plain text without control or bidi characters. */
export function formatNotesPlainText(text: string): string {
  return sanitizeWorkbenchMultiline(text);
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
  const formatClock = options.formatClock ?? formatClockFallback;
  const addedTag = sanitizeWorkbenchInline(options.addedTag);
  const filtered = filterNotesPreviewSections(sections, filter);
  const blocks: string[] = [];

  for (const section of filtered) {
    const itemLines: string[] = [];
    for (const line of section.lines) {
      const cleanLine = sanitizeWorkbenchInline(line.text);
      if (cleanLine === '') continue;
      if (line.own) {
        itemLines.push(`- ${cleanLine}`);
      } else {
        const meta: string[] = [];
        if (addedTag !== '') meta.push(addedTag);
        if (line.seconds !== null) meta.push(formatClock(line.seconds));
        itemLines.push(meta.length > 0 ? `- [${meta.join(' · ')}] ${cleanLine}` : `- ${cleanLine}`);
      }
    }
    if (itemLines.length === 0) continue;
    const heading =
      section.key !== null ? sanitizeWorkbenchInline(options.sectionHeadingOf?.(section.key) ?? '') : '';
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
  const hasSummary = sanitizeWorkbenchMultiline(answer.summary) !== '';
  const decisions = answer.decisions.length;
  const items = answer.items.length;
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
  const summaryHeading = sanitizeWorkbenchInline(options.summaryHeading);
  const decisionsHeading = sanitizeWorkbenchInline(options.decisionsHeading);
  const itemsHeading = sanitizeWorkbenchInline(options.itemsHeading);
  const unassignedLabel = sanitizeWorkbenchInline(options.unassignedLabel);

  const cleanSummary = sanitizeWorkbenchMultiline(answer.summary);
  if (cleanSummary !== '') {
    blocks.push(summaryHeading !== '' ? `${summaryHeading}\n${cleanSummary}` : cleanSummary);
  }

  const decisionLines: string[] = [];
  for (const decision of answer.decisions) {
    const text = sanitizeWorkbenchInline(decision.text);
    if (text === '') continue;
    const cite = options.citeLine ? sanitizeWorkbenchInline(options.citeLine(decision.noteLine)) : '';
    decisionLines.push(cite !== '' ? `- ${text} (${cite})` : `- ${text}`);
  }
  if (decisionLines.length > 0) {
    blocks.push(
      decisionsHeading !== '' ? `${decisionsHeading}\n${decisionLines.join('\n')}` : decisionLines.join('\n'),
    );
  }

  const itemLines: string[] = [];
  for (const item of answer.items) {
    const title = sanitizeWorkbenchInline(item.title);
    if (title === '') continue;
    const meta: string[] = [];
    const owner = safeOwnerLabel(item.who);
    if (owner !== '') meta.push(owner);
    else if (unassignedLabel !== '') meta.push(unassignedLabel);
    const when = sanitizeWorkbenchInline(item.when);
    if (when !== '') meta.push(when);
    const cite = options.citeLine ? sanitizeWorkbenchInline(options.citeLine(item.noteLine)) : '';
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

/** Produces a canonical key for slug + OpenFocusAsk filters independent of property order or undefined fields. */
export function canonicalOpenFocusAskKey(slug: string, ask: OpenFocusAsk): string {
  return JSON.stringify([
    slug,
    ask.partyId ?? null,
    ask.dealId ?? null,
    ask.projectId ?? null,
    ask.ownerScope ?? null,
    ask.overdueOnly === true,
    typeof ask.q === 'string' ? ask.q.trim() : '',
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

/** Filters Top-5 focus picks by all / overdue / unassigned. */
export function filterOpenFocusPicks(
  picks: readonly OpenFocusPick[],
  filter: OpenFocusFilter,
): OpenFocusPick[] {
  if (filter === 'all') return [...picks];
  if (filter === 'overdue') return picks.filter((pick) => pick.overdue);
  return picks.filter((pick) => !pick.assigned);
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
  const heading = sanitizeWorkbenchInline(options.heading);
  if (heading !== '') lines.push(heading);

  const overdueLabel = sanitizeWorkbenchInline(options.overdueLabel);
  const unassignedLabel = sanitizeWorkbenchInline(options.unassignedLabel);

  let rowNumber = 0;
  for (const pick of visible) {
    const title = sanitizeWorkbenchInline(pick.title);
    if (title === '') continue;
    rowNumber += 1;
    const meta: string[] = [];
    if (pick.overdue && overdueLabel !== '') meta.push(overdueLabel);
    if (pick.whenDate !== null) {
      const formattedDate = options.formatDate ? options.formatDate(pick.whenDate) : pick.whenDate;
      const due = sanitizeWorkbenchInline(options.dueLabel(formattedDate));
      if (due !== '') meta.push(due);
    }
    if (!pick.assigned && unassignedLabel !== '') meta.push(unassignedLabel);
    const meetingTitle = sanitizeWorkbenchInline(pick.meetingTitle);
    if (meetingTitle !== '') {
      const meeting = sanitizeWorkbenchInline(options.meetingLabel(meetingTitle));
      if (meeting !== '') meta.push(meeting);
    }
    const rowLine =
      meta.length > 0 ? `${rowNumber}. [ ] ${title} (${meta.join(' · ')})` : `${rowNumber}. [ ] ${title}`;
    lines.push(rowLine);
    if (pick.reason !== null) {
      const reason = sanitizeWorkbenchInline(pick.reason);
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
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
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
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue;
    const code = ch.codePointAt(0) ?? 0;
    if (!isUnsafeCodePoint(code)) return true;
  }
  return false;
}

/** Extracts up to `maxLines` sanitized non-empty preview lines from transcript text. */
export function extractTranscriptPreviewLines(
  text: string,
  maxLines = 2,
  maxLineChars = 140,
  stopAfterTruncated = false,
): { lines: string[]; totalNonEmptyLines: number; truncated: boolean } {
  const safeMaxLines = Math.max(1, Math.floor(maxLines));
  const safeMaxChars = Math.max(16, Math.floor(maxLineChars));
  const preview: string[] = [];
  let totalNonEmptyLines = 0;
  let anyClipped = false;

  let pos = 0;
  const len = text.length;
  while (pos <= len) {
    const nextNl = text.indexOf('\n', pos);
    const nextCr = text.indexOf('\r', pos);
    let end = len;
    if (nextNl !== -1 && nextNl < end) end = nextNl;
    if (nextCr !== -1 && nextCr < end) end = nextCr;

    const rawLine = text.slice(pos, end);
    if (end < len) {
      pos = text[end] === '\r' && text[end + 1] === '\n' ? end + 2 : end + 1;
    } else {
      pos = len + 1;
    }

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

function resolveTranscriptFormatLabel(name: string, fallbackFormat: PickedTranscriptFile['format']): string {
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
  const cleanName = sanitizeWorkbenchInline(file.name) || `transcript.${file.format}`;
  const formatLabel = resolveTranscriptFormatLabel(cleanName, file.format);
  const bytes =
    typeof rawFileBytes === 'number' && Number.isFinite(rawFileBytes) && rawFileBytes >= 0
      ? rawFileBytes
      : new TextEncoder().encode(file.text).byteLength;
  const preview = extractTranscriptPreviewLines(file.text, 2, 140, true);
  return {
    name: cleanName,
    formatLabel,
    sizeLabel: formatFileSizeLabel(bytes),
    linesCount: file.count,
    previewLines: preview.lines,
    truncated: preview.truncated,
  };
}
