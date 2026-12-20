// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 2 (#7762, Refs #7760, #10535): Pure client-side helpers for the bidirectional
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
const MAX_RECAP_LINE_LEN = 400;
const MAX_VY_SUMMARY_LEN = 1_000;
const MAX_VY_BULLET_LEN = 400;
const MAX_FALLBACK_DATE_LEN = 80;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;

const SINGLE_LINE_BREAK_OR_SPACE_RE = /[\r\n\t\v\f\u0085\u2028\u2029\p{White_Space}]/gu;
const LINE_BREAK_OR_SPACE_RE = /[\r\n\t\v\f\u0085\u2028\u2029\p{White_Space}]+/gu;
const CONTROL_OR_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
const ISO_DATE_PREFIX_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[TtZz\s])/;
const ISO_DATETIME_TIME_PREFIX_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[Tt\s]\d{1,2}:/;
const AMBIGUOUS_SLASH_DATE_RE = /^\d{1,2}\/\d{1,2}\/\d{4}(?:$|\s)/;
const MARKDOWN_DATE_UNSAFE_RE = /[_*`~\\[\]<>]/g;
const LEADING_MARKDOWN_BLOCK_RE = /^(?:(?:#{1,6}|>)\s*)+/;

function sanitizeInlineText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  return raw
    .toWellFormed()
    .replace(LINE_BREAK_OR_SPACE_RE, ' ')
    .replace(CONTROL_OR_BIDI_RE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
}

function sliceCodePoints(text: string, max: number): string {
  if (typeof text !== 'string' || text.length === 0 || !Number.isFinite(max)) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const safe = text.toWellFormed();
  if (safe.length <= limit) return safe;
  let end = limit;
  const lastCode = safe.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return safe.slice(0, end);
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

function parseChecklistLine(line: string): { checked: boolean; text: string } | null {
  const cleanLine = line
    .toWellFormed()
    .replace(SINGLE_LINE_BREAK_OR_SPACE_RE, ' ')
    .replace(CONTROL_OR_BIDI_RE, '');
  let i = 0;
  const len = cleanLine.length;
  while (i < len && cleanLine[i] === ' ') i += 1;
  if (i >= len) return null;
  const marker = cleanLine[i];
  if (marker !== '-' && marker !== '*') return null;
  i += 1;
  const afterMarker = i;
  while (i < len && cleanLine[i] === ' ') i += 1;
  if (i === afterMarker) return null;
  if (i + 2 >= len || cleanLine[i] !== '[' || cleanLine[i + 2] !== ']') return null;
  const mark = cleanLine[i + 1];
  if (mark !== ' ' && mark !== 'x' && mark !== 'X') return null;
  i += 3;
  if (i < len && cleanLine[i] !== ' ') return null;
  while (i < len && cleanLine[i] === ' ') i += 1;
  const text = sliceCodePoints(sanitizeInlineText(cleanLine.slice(i)), TODO_TITLE_MAX).trim();
  return { checked: mark !== ' ', text };
}

/**
 * Extracts unchecked Markdown checklist items (`- [ ] ...` or `* [ ] ...`) in strictly linear O(n) time,
 * skipping fenced code blocks, deduplicating case- and NFC-insensitively, sanitizing, and capping at 20 items.
 */
export function extractUncheckedChecklistItems(body: string): string[] {
  if (typeof body !== 'string' || body.length === 0) return [];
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
    const parsed = parseChecklistLine(line);
    if (!parsed || parsed.checked || parsed.text.length === 0) continue;
    const key = parsed.text.normalize('NFC').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(parsed.text);
    if (items.length >= MAX_EXTRACTED_CHECKLIST_ITEMS) break;
  }

  return items;
}

type ParsedMeetingDate =
  | { kind: 'valid'; date: Date }
  | { kind: 'invalid_calendar' }
  | { kind: 'unparsed' };

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return (
    !Number.isNaN(probe.getTime()) &&
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function parseValidDate(trimmed: string): ParsedMeetingDate {
  if (AMBIGUOUS_SLASH_DATE_RE.test(trimmed)) {
    return { kind: 'unparsed' };
  }
  const isoMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (!isValidGregorianDate(year, month, day)) {
      return { kind: 'invalid_calendar' };
    }
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) {
    return ISO_DATETIME_TIME_PREFIX_RE.test(trimmed)
      ? { kind: 'invalid_calendar' }
      : { kind: 'unparsed' };
  }
  return { kind: 'valid', date: new Date(ms) };
}

function sanitizeFallbackDate(trimmed: string): string {
  const stripped = sanitizeInlineText(trimmed.replace(MARKDOWN_DATE_UNSAFE_RE, ' '));
  return sliceCodePoints(stripped, MAX_FALLBACK_DATE_LEN).trim();
}

function formatPrepMeetingDate(startAt: string | null | undefined, locale: 'vi' | 'en'): string {
  const trimmed = sanitizeInlineText(startAt);
  if (!trimmed) return '';
  const parsed = parseValidDate(trimmed);
  if (parsed.kind === 'invalid_calendar') return '';
  if (parsed.kind === 'unparsed') {
    const fallback = sanitizeFallbackDate(trimmed);
    if (!fallback) return '';
    return locale === 'en' ? `_Meeting time: ${fallback}_` : `_Thời gian họp: ${fallback}_`;
  }
  try {
    const parts = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'vi-VN', {
      timeZone: DEFAULT_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      hourCycle: 'h23',
    }).formatToParts(parsed.date);
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
    const day = part('day');
    const month = part('month');
    const year = part('year');
    const rawHour = part('hour');
    const hour = rawHour === '24' ? '00' : rawHour;
    const minute = part('minute');
    if (!day || !month || !year || !hour || !minute) return '';
    const formatted = `${day}/${month}/${year} ${hour}:${minute}`;
    return locale === 'en' ? `_Meeting time: ${formatted}_` : `_Thời gian họp: ${formatted}_`;
  } catch {
    return '';
  }
}

/** Builds a structured private meeting prep note draft in Vietnamese or English. */
export function buildMeetingPrepNoteDraft(
  meeting: { title: string; startAt?: string | null | undefined },
  locale: 'vi' | 'en',
): { title: string; body: string } {
  const resolvedLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const cleanTitle = sanitizeInlineText(meeting?.title);
  const fallbackName = resolvedLocale === 'en' ? 'Upcoming meeting' : 'Cuộc họp sắp tới';
  const prefix = resolvedLocale === 'en' ? 'Meeting prep: ' : 'Chuẩn bị họp: ';
  const title = sliceCodePoints(`${prefix}${cleanTitle || fallbackName}`, NOTE_TITLE_MAX).trim();
  const timeLine = formatPrepMeetingDate(meeting?.startAt, resolvedLocale);

  const sections =
    resolvedLocale === 'en'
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

  const body = sliceCodePoints(sections.filter(Boolean).join('\n\n'), NOTE_BODY_MAX);
  return { title, body };
}

function normalizePrepLookupTitle(raw: unknown): string {
  const sanitized = sanitizeInlineText(raw);
  return sanitized ? normalizeWikiTitle(sanitized.normalize('NFC')) : '';
}

/** Finds an existing non-trashed meeting prep note matching the generated prep title for either locale. */
export function findExistingMeetingPrepNote<T extends { id: string; title: string; deletedAt: string | null }>(
  notes: readonly T[],
  meetingTitle: string,
): T | null {
  if (!Array.isArray(notes)) return null;
  const clean = sanitizeInlineText(meetingTitle);
  if (!clean) return null;
  const targets = new Set([
    normalizePrepLookupTitle(buildMeetingPrepNoteDraft({ title: clean }, 'vi').title),
    normalizePrepLookupTitle(buildMeetingPrepNoteDraft({ title: clean }, 'en').title),
  ]);
  for (const note of notes) {
    if (!note || typeof note !== 'object' || note.deletedAt !== null) continue;
    const normalized = normalizePrepLookupTitle(note.title);
    if (normalized && targets.has(normalized)) return note;
  }
  return null;
}

function parseBulletText(line: string): string | null {
  const cleanLine = line
    .toWellFormed()
    .replace(SINGLE_LINE_BREAK_OR_SPACE_RE, ' ')
    .replace(CONTROL_OR_BIDI_RE, '');
  let i = 0;
  const len = cleanLine.length;
  while (i < len && cleanLine[i] === ' ') i += 1;
  if (i >= len) return null;
  if (cleanLine[i] !== '-' && cleanLine[i] !== '*') return null;
  i += 1;
  const afterMarker = i;
  while (i < len && cleanLine[i] === ' ') i += 1;
  if (i === afterMarker) return null;
  const text = sanitizeInlineText(cleanLine.slice(i));
  return text.length > 0 ? text : null;
}

function isMetadataTimeLine(trimmed: string): boolean {
  const nfc = trimmed.normalize('NFC');
  return (
    (nfc.startsWith('_Thời gian họp:') && nfc.endsWith('_')) ||
    (nfc.startsWith('_Meeting time:') && nfc.endsWith('_'))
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
  const resolvedLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const title =
    sliceCodePoints(sanitizeInlineText(note?.title), NOTE_TITLE_MAX).trim() ||
    (resolvedLocale === 'en' ? 'Meeting' : 'Cuộc họp');
  const body = typeof note?.body === 'string' ? note.body : '';
  const lines = body.length > 0 ? splitLinesLinear(body) : [];

  const summaryLines: string[] = [];
  const decisions: string[] = [];
  const seenDecisions = new Set<string>();
  const checklistItems = extractUncheckedChecklistItems(body);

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
    const trimmed = sanitizeInlineText(rawLine);
    if (!trimmed || isMetadataTimeLine(trimmed)) continue;

    if (trimmed.startsWith('#')) {
      let hashes = 0;
      while (hashes < trimmed.length && trimmed[hashes] === '#') hashes += 1;
      const heading = trimmed.slice(hashes).trim().normalize('NFC').toLowerCase();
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
      if (trimmed === '-' || trimmed === '*') continue;
      const bullet = parseBulletText(rawLine);
      const text = sliceCodePoints(bullet ?? trimmed, MAX_RECAP_LINE_LEN).trim();
      if (text) {
        const key = text.normalize('NFC').toLowerCase();
        if (!seenDecisions.has(key) && decisions.length < MAX_RECAP_DECISIONS) {
          seenDecisions.add(key);
          decisions.push(text);
        }
      }
      continue;
    }

    if (section === 'intro' || section === 'other') {
      if (parseChecklistLine(rawLine) !== null) continue;
      if (summaryLines.length < MAX_RECAP_SUMMARY_LINES) {
        const bounded = sliceCodePoints(trimmed, MAX_RECAP_LINE_LEN).trim();
        if (bounded) summaryLines.push(bounded);
      }
    }
  }

  const safeVy = vySummary && typeof vySummary === 'object' ? vySummary : undefined;
  const rawVyText = sanitizeInlineText(safeVy?.summary).replace(LEADING_MARKDOWN_BLOCK_RE, '');
  const vyText = sliceCodePoints(rawVyText, MAX_VY_SUMMARY_LEN).trim();
  const vyBullets: string[] = [];
  if (Array.isArray(safeVy?.bullets)) {
    const seenVyBullets = new Set<string>();
    for (const rawBullet of safeVy.bullets) {
      const cleanBullet = sliceCodePoints(sanitizeInlineText(rawBullet), MAX_VY_BULLET_LEN).trim();
      if (!cleanBullet) continue;
      const key = cleanBullet.normalize('NFC').toLowerCase();
      if (seenVyBullets.has(key)) continue;
      seenVyBullets.add(key);
      vyBullets.push(cleanBullet);
      if (vyBullets.length >= MAX_RECAP_SUMMARY_LINES) break;
    }
  }

  const blocks: string[] = [];
  blocks.push(
    resolvedLocale === 'en'
      ? `Hi team, here is a quick recap from "${title}":`
      : `Chào cả nhà, gửi nhanh tổng kết cuộc họp "${title}":`,
  );

  if (vyText || vyBullets.length > 0) {
    const vyLines: string[] = [];
    if (vyText) vyLines.push(vyText);
    for (const b of vyBullets) vyLines.push(`- ${b}`);
    blocks.push(
      `${resolvedLocale === 'en' ? 'Key summary (Vy draft):' : 'Tóm tắt chính (bản nháp Vy):'}\n${vyLines.join('\n')}`,
    );
  } else if (summaryLines.length > 0) {
    blocks.push(
      `${resolvedLocale === 'en' ? 'Key summary:' : 'Tóm tắt chính:'}\n${summaryLines.join('\n')}`,
    );
  }

  if (decisions.length > 0) {
    blocks.push(
      `${resolvedLocale === 'en' ? 'Decisions:' : 'Quyết định đã chốt:'}\n${decisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }

  if (checklistItems.length > 0) {
    blocks.push(
      `${resolvedLocale === 'en' ? 'Next action items:' : 'Việc cần làm tiếp theo:'}\n${checklistItems.map((item) => `- ${item}`).join('\n')}`,
    );
  }

  return blocks.join('\n\n');
}

function normalizeBodyForStaleness(text: string): string {
  const lines = splitLinesLinear(text);
  const normalized: string[] = [];
  for (const line of lines) {
    const clean = sanitizeInlineText(line).normalize('NFC');
    if (clean.length > 0) {
      normalized.push(clean);
    }
  }
  return normalized.join('\n');
}

/**
 * Compares a saved meeting note body with the expected latest formatted summary body
 * using normalized whitespace and NFC Unicode so benign differences do not cause false positives.
 */
export function isMeetingNoteStale(noteBody: string, expectedBody: string): boolean {
  if (typeof expectedBody !== 'string') return false;
  const expectedNorm = normalizeBodyForStaleness(expectedBody);
  if (expectedNorm.length === 0) return false;
  const noteNorm = typeof noteBody === 'string' ? normalizeBodyForStaleness(noteBody) : '';
  return noteNorm !== expectedNorm;
}
