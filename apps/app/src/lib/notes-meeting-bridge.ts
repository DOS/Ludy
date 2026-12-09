// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 2 (#7762, Refs #7760): Pure client-side helpers for the bidirectional
// AI Meeting Notes <-> Ludy Notes hub, meeting prep note drafts, deterministic follow-up
// recaps (100% AI-off capable), O(n) unchecked checklist extraction, and staleness detection.
import {
  DEFAULT_TIME_ZONE,
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  TODO_TITLE_MAX,
} from '@ludy/kernel-contract';
import { fenceMarkerOfLine, isClosingFenceLine, normalizeWikiTitle } from './notes.ts';

const MAX_EXTRACTED_CHECKLIST_ITEMS = 20;
const MAX_RECAP_SUMMARY_LINES = 6;
const MAX_RECAP_DECISIONS = 10;

function collapseInlineSpaces(raw: string): string {
  let out = '';
  let inSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === ' ' || ch === '\t') {
      if (!inSpace && out.length > 0) {
        out += ' ';
        inSpace = true;
      }
    } else {
      out += ch;
      inSpace = false;
    }
  }
  return out.endsWith(' ') ? out.slice(0, -1) : out;
}

function splitLinesLinear(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      lines.push(text.slice(start, i));
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      start = i + 1;
    }
  }
  lines.push(text.slice(start));
  return lines;
}

function parseUncheckedChecklistLine(line: string): string | null {
  let i = 0;
  const len = line.length;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i >= len) return null;
  const marker = line[i];
  if (marker !== '-' && marker !== '*') return null;
  i += 1;
  const afterMarker = i;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i === afterMarker) return null;
  if (i + 2 >= len || line[i] !== '[' || line[i + 1] !== ' ' || line[i + 2] !== ']') return null;
  i += 3;
  const afterBox = i;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i === afterBox) return null;
  const text = collapseInlineSpaces(line.slice(i)).slice(0, TODO_TITLE_MAX).trim();
  return text.length > 0 ? text : null;
}

/**
 * Extracts unchecked Markdown checklist items (`- [ ] ...` or `* [ ] ...`) in strictly linear O(n) time,
 * skipping fenced code blocks, deduplicating case-insensitively, trimming, and capping at 20 items.
 */
export function extractUncheckedChecklistItems(body: string): string[] {
  if (!body) return [];
  const lines = splitLinesLinear(body);
  const items: string[] = [];
  const seen = new Set<string>();
  let fence: { char: '`' | '~'; len: number } | null = null;

  for (const line of lines) {
    if (fence !== null) {
      if (isClosingFenceLine(line, fence)) fence = null;
      continue;
    }
    const opening = fenceMarkerOfLine(line);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    const parsed = parseUncheckedChecklistLine(line);
    if (!parsed) continue;
    const key = parsed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(parsed);
    if (items.length >= MAX_EXTRACTED_CHECKLIST_ITEMS) break;
  }

  return items;
}

function formatPrepMeetingDate(startAt: string | null | undefined, locale: 'vi' | 'en'): string {
  if (!startAt) return '';
  const trimmed = startAt.trim();
  if (!trimmed) return '';
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return locale === 'en' ? `_Meeting time: ${trimmed}_` : `_Thời gian họp: ${trimmed}_`;
  }
  const parts = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
    timeZone: DEFAULT_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const formatted = `${part('day')}/${part('month')}/${part('year')} ${part('hour')}:${part('minute')}`;
  return locale === 'en' ? `_Meeting time: ${formatted}_` : `_Thời gian họp: ${formatted}_`;
}

/** Builds a structured private meeting prep note draft in Vietnamese or English. */
export function buildMeetingPrepNoteDraft(
  meeting: { title: string; startAt?: string | null | undefined },
  locale: 'vi' | 'en',
): { title: string; body: string } {
  const cleanTitle = collapseInlineSpaces(meeting.title);
  const fallbackName = locale === 'en' ? 'Upcoming meeting' : 'Cuộc họp sắp tới';
  const prefix = locale === 'en' ? 'Meeting prep: ' : 'Chuẩn bị họp: ';
  const title = `${prefix}${cleanTitle || fallbackName}`.slice(0, NOTE_TITLE_MAX).trim();
  const timeLine = formatPrepMeetingDate(meeting.startAt, locale);

  const sections =
    locale === 'en'
      ? [
          timeLine,
          '## Goals\n- ',
          '## Agenda & key decisions\n- ',
          '## Notes & action items\n- [ ] ',
        ]
      : [
          timeLine,
          '## Mục tiêu\n- ',
          '## Nội dung cần chốt\n- ',
          '## Ghi chép & hành động\n- [ ] ',
        ];

  const body = sections.filter(Boolean).join('\n\n').slice(0, NOTE_BODY_MAX);
  return { title, body };
}

/** Finds an existing non-trashed meeting prep note matching the generated prep title for either locale. */
export function findExistingMeetingPrepNote<T extends { id: string; title: string; deletedAt: string | null }>(
  notes: readonly T[],
  meetingTitle: string,
): T | null {
  const clean = collapseInlineSpaces(meetingTitle);
  if (!clean) return null;
  const targets = new Set([
    normalizeWikiTitle(buildMeetingPrepNoteDraft({ title: clean }, 'vi').title),
    normalizeWikiTitle(buildMeetingPrepNoteDraft({ title: clean }, 'en').title),
  ]);
  for (const note of notes) {
    if (note.deletedAt !== null) continue;
    if (targets.has(normalizeWikiTitle(note.title))) return note;
  }
  return null;
}

function parseBulletText(line: string): string | null {
  let i = 0;
  const len = line.length;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i >= len) return null;
  if (line[i] !== '-' && line[i] !== '*') return null;
  i += 1;
  const afterMarker = i;
  while (i < len && (line[i] === ' ' || line[i] === '\t')) i += 1;
  if (i === afterMarker) return null;
  const text = collapseInlineSpaces(line.slice(i));
  return text.length > 0 ? text : null;
}

function isMetadataTimeLine(trimmed: string): boolean {
  return (
    (trimmed.startsWith('_Thời gian họp:') && trimmed.endsWith('_')) ||
    (trimmed.startsWith('_Meeting time:') && trimmed.endsWith('_'))
  );
}

/**
 * Formats a deterministic, 100% AI-off Vietnamese or English follow-up recap message
 * ready for human review and manual copy/paste (never auto-sent).
 * Optionally incorporates a loaded Vy summary draft when explicitly passed.
 */
export function buildDeterministicMeetingRecap(
  note: { title: string; body: string },
  locale: 'vi' | 'en',
  vySummary?: { summary?: string | undefined; bullets?: readonly string[] | undefined } | undefined,
): string {
  const title = collapseInlineSpaces(note.title) || (locale === 'en' ? 'Meeting' : 'Cuộc họp');
  const lines = splitLinesLinear(note.body);

  const summaryLines: string[] = [];
  const decisions: string[] = [];
  const checklistItems = extractUncheckedChecklistItems(note.body);

  type SectionKind = 'intro' | 'decisions' | 'actions' | 'chapters' | 'other';
  let section: SectionKind = 'intro';
  let fence: { char: '`' | '~'; len: number } | null = null;

  for (const rawLine of lines) {
    if (fence !== null) {
      if (isClosingFenceLine(rawLine, fence)) fence = null;
      continue;
    }
    const opening = fenceMarkerOfLine(rawLine);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    const trimmed = collapseInlineSpaces(rawLine);
    if (!trimmed || isMetadataTimeLine(trimmed)) continue;

    if (trimmed.startsWith('#')) {
      let hashes = 0;
      while (hashes < trimmed.length && trimmed[hashes] === '#') hashes += 1;
      const heading = trimmed.slice(hashes).trim().toLowerCase();
      if (heading.includes('quyết định') || heading.includes('decision')) {
        section = 'decisions';
      } else if (
        heading.includes('công việc') ||
        heading.includes('hành động') ||
        heading.includes('action')
      ) {
        section = 'actions';
      } else if (heading.includes('mục lục') || heading.includes('chapter')) {
        section = 'chapters';
      } else {
        section = 'other';
      }
      continue;
    }

    if (section === 'decisions') {
      const bullet = parseBulletText(rawLine);
      const text = bullet ?? trimmed;
      if (text && decisions.length < MAX_RECAP_DECISIONS) {
        decisions.push(text);
      }
      continue;
    }

    if (section === 'intro' || section === 'other') {
      if (parseUncheckedChecklistLine(rawLine) !== null) continue;
      if (summaryLines.length < MAX_RECAP_SUMMARY_LINES) {
        summaryLines.push(trimmed);
      }
    }
  }

  const vyText = vySummary?.summary ? collapseInlineSpaces(vySummary.summary) : '';
  const vyBullets = (vySummary?.bullets ?? [])
    .map((b) => collapseInlineSpaces(b))
    .filter((b) => b.length > 0);

  const blocks: string[] = [];
  blocks.push(
    locale === 'en'
      ? `Hi team, here is a quick recap from "${title}":`
      : `Chào cả nhà, gửi nhanh tổng kết cuộc họp "${title}":`,
  );

  if (vyText || vyBullets.length > 0) {
    const vyLines: string[] = [];
    if (vyText) vyLines.push(vyText);
    for (const b of vyBullets) vyLines.push(`- ${b}`);
    blocks.push(
      `${locale === 'en' ? 'Key summary (Vy draft):' : 'Tóm tắt chính (bản nháp Vy):'}\n${vyLines.join('\n')}`,
    );
  } else if (summaryLines.length > 0) {
    blocks.push(
      `${locale === 'en' ? 'Key summary:' : 'Tóm tắt chính:'}\n${summaryLines.join('\n')}`,
    );
  }

  if (decisions.length > 0) {
    blocks.push(
      `${locale === 'en' ? 'Decisions:' : 'Quyết định đã chốt:'}\n${decisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }

  if (checklistItems.length > 0) {
    blocks.push(
      `${locale === 'en' ? 'Next action items:' : 'Việc cần làm tiếp theo:'}\n${checklistItems.map((item) => `- ${item}`).join('\n')}`,
    );
  }

  return blocks.join('\n\n');
}

function normalizeBodyForStaleness(text: string): string {
  const lines = splitLinesLinear(text);
  const normalized: string[] = [];
  for (const line of lines) {
    const clean = collapseInlineSpaces(line);
    if (clean.length > 0) {
      normalized.push(clean);
    }
  }
  return normalized.join('\n');
}

/**
 * Compares a saved meeting note body with the expected latest formatted summary body
 * using normalized whitespace so benign line-ending or spacing differences do not cause false positives.
 */
export function isMeetingNoteStale(noteBody: string, expectedBody: string): boolean {
  const expectedNorm = normalizeBodyForStaleness(expectedBody);
  if (expectedNorm.length === 0) return false;
  const noteNorm = normalizeBodyForStaleness(noteBody);
  return noteNorm !== expectedNorm;
}
