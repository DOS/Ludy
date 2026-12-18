// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers, sanitizers, builders, and role gates for Mobile Meetings Slice 3y (#9817, Refs #4889):
// (1) Overdue Action-Item Reminder Composer (Zalo 2,000-char safe, AI-off deterministic + optional Vy wording),
// (2) Speaker Talk-Time & Speaking Style Card (strictly factual transcript metrics, AI-off),
// (3) Owner/Admin Meetings Governance (Org Glossary CRUD up to 60 terms & Org External Minutes Links).

import type { Locale } from '../approvals/format.ts';
import { isValidUuid, type OrgRole } from '../conversations/model.ts';

// ---------------------------------------------------------------------------
// Shared constants (locked against contract schemas in meetings-contract-sync.test.ts)
// ---------------------------------------------------------------------------

export const REMINDER_ITEMS_MAX = 50;
export const REMINDER_MAX_CHARS = 2000;
export const REMINDER_GREETING_MAX = 100;
export const REMINDER_CLOSING_MAX = 200;
export const REMINDER_WORDS_AI_STATES = ['used', 'off', 'busy', 'budget', 'failed'] as const;

export const SPEAKING_STYLE_SPEAKERS_MAX = 100;
export const SPEAKING_STYLE_TOP = 3;

export const GLOSSARY_TERM_MAX = 40;
export const GLOSSARY_TERMS_MAX = 60;
export const GLOSSARY_TERM_DIGITS_MAX = 4;

export const ORG_MINUTES_LINKS_MAX = 100;

// Invisible/control character class matching the shared server sanitization rules.
const INVISIBLE_PATTERN =
  '(?:[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u115f\\u1160\\u180b-\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\u2800\\u3164\\uffa0\\ufeff\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]|\\u034f)';
const INVISIBLE_STRIP_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
// Multiline variant keeps newline (U+000A) so user-edited reminder paragraphs remain intact.
const INVISIBLE_KEEP_NEWLINE_PATTERN =
  '(?:[\\u0000-\\u0009\\u000b-\\u001f\\u007f-\\u009f\\u00ad\\u061c\\u115f\\u1160\\u180b-\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\u2800\\u3164\\uffa0\\ufeff\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}]|\\u034f)';
const INVISIBLE_KEEP_NEWLINE_RE = new RegExp(INVISIBLE_KEEP_NEWLINE_PATTERN, 'gu');
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const CONTROL_CHECK_RE = new RegExp(
  `${INVISIBLE_PATTERN}|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]`,
  'u',
);
const UUID_PATTERN_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const NAME_PLACEHOLDER_RE = /\{\{\s*name\s*\}\}/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanOneLine(raw: string): string {
  return raw
    .replace(LONE_SURROGATE_RE, ' ')
    .replace(INVISIBLE_STRIP_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .normalize('NFC');
}

function stripRawUuids(text: string): string {
  return text.replace(UUID_PATTERN_RE, '').replace(/[ \t]{2,}/g, ' ').trim();
}

function cleanReminderLine(raw: string): string {
  return stripRawUuids(
    raw
      .normalize('NFC')
      .replace(LONE_SURROGATE_RE, ' ')
      .replace(INVISIBLE_STRIP_RE, ' ')
      .replace(/[\p{Cc}\p{Cf}{}]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim(),
  );
}

// ---------------------------------------------------------------------------
// 1. Overdue Action-Item Reminder Composer
// ---------------------------------------------------------------------------

export interface ReminderOverdueItem {
  itemId: string;
  title: string;
  dueOn: string;
}

export interface ReminderOverdueItems {
  meetingId: string;
  items: ReminderOverdueItem[];
}

export type ReminderLate = 'days' | 'week' | 'weeks';
export type ReminderLanguage = 'vi' | 'en';
export type ReminderWordsAiState = (typeof REMINDER_WORDS_AI_STATES)[number];

export interface ReminderWords {
  greeting: string;
  closing: string;
}

export interface ReminderWording {
  ai: ReminderWordsAiState;
  words: ReminderWords | null;
}

export interface MeetingReminderLabels {
  greeting: string;
  line: (title: string, due: string) => string;
  closing: string;
}

export interface MeetingReminderDraft {
  text: string;
  ok: boolean;
  length: number;
  fits: boolean;
}

export function canViewOverdueReminderCard(input: {
  role: OrgRole;
  hasPublishedMinutes: boolean;
  resultsRestricted?: boolean;
  accessRevoked?: boolean;
}): boolean {
  return (
    input.role !== 'viewer' &&
    input.hasPublishedMinutes &&
    !input.resultsRestricted &&
    !input.accessRevoked
  );
}

/**
 * Formats an ISO calendar day ("2026-12-31") as "31/12/2026", or returns null for invalid dates.
 */
export function formatReminderDay(dueOn: string): string | null {
  const match = ISO_DAY_RE.exec(dueOn);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${match[3]}/${match[2]}/${match[1]}`;
}

/**
 * Whole days elapsed since the due day began in Vietnam time (UTC+7); clamped to >= 0.
 */
export function computeDaysOverdue(dueOn: string, now: Date = new Date()): number {
  if (formatReminderDay(dueOn) === null) return 0;
  const dueMs = Date.parse(`${dueOn}T00:00:00+07:00`);
  if (Number.isNaN(dueMs)) return 0;
  return Math.max(0, Math.floor((now.getTime() - dueMs) / 86_400_000));
}

/**
 * Maps overdue day count into the coarse lateness bucket sent to Vy wording (`days` | `week` | `weeks`).
 */
export function reminderLateOf(daysOverdue: number): ReminderLate {
  return daysOverdue <= 3 ? 'days' : daysOverdue <= 10 ? 'week' : 'weeks';
}

const EMPTY_REMINDER_DRAFT: MeetingReminderDraft = { text: '', ok: false, length: 0, fits: true };

/**
 * Pure deterministic builder mirroring the shared reminder draft rules:
 * enforces Zalo 2,000-char limit (never silently truncates), strips control/bidi/braces/UUIDs,
 * and refuses invalid due dates or unresolved name placeholders.
 */
export function buildMeetingReminderDraft(input: {
  title: string;
  dueOn: string;
  labels: MeetingReminderLabels;
  max?: number;
}): MeetingReminderDraft {
  const max = input.max ?? REMINDER_MAX_CHARS;
  const title = cleanReminderLine(input.title);
  const day = formatReminderDay(input.dueOn);
  if (title === '' || day === null) return EMPTY_REMINDER_DRAFT;

  const greeting = cleanReminderLine(input.labels.greeting);
  const line = cleanReminderLine(input.labels.line(title, day));
  const closing = cleanReminderLine(input.labels.closing);
  if (line === '') return EMPTY_REMINDER_DRAFT;

  const text = [greeting, line, closing].filter((block) => block !== '').join('\n\n');
  if (NAME_PLACEHOLDER_RE.test(text)) return EMPTY_REMINDER_DRAFT;

  return {
    text,
    ok: true,
    length: text.length,
    fits: text.length <= max,
  };
}

/**
 * Sanitizes user-edited reminder text before copying or sharing: preserves paragraph breaks
 * while stripping control/bidi/invisible characters, braces, and accidental raw UUIDs.
 */
export function sanitizeReminderShareText(raw: string): string {
  const normalized = raw
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(LONE_SURROGATE_RE, ' ')
    .replace(INVISIBLE_KEEP_NEWLINE_RE, ' ')
    .replace(/[{}]/g, ' ');
  const lines = normalized
    .split('\n')
    .map((line) => stripRawUuids(line.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/[ \t]+/gu, ' ').trim()));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function sanitizeOverdueItems(
  raw: unknown,
  expectedMeetingId: string,
): ReminderOverdueItems | null {
  if (!isRecord(raw)) return null;
  const rawMeetingId = typeof raw.meetingId === 'string' ? raw.meetingId.trim() : '';
  const meetingId = isValidUuid(rawMeetingId) ? rawMeetingId.toLowerCase() : expectedMeetingId.toLowerCase();
  if (!isValidUuid(meetingId)) return null;
  if (!Array.isArray(raw.items)) return null;

  const items: ReminderOverdueItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    if (items.length >= REMINDER_ITEMS_MAX) break;
    if (!isRecord(entry)) continue;
    const itemId = typeof entry.itemId === 'string' ? entry.itemId.trim().toLowerCase() : '';
    const title = typeof entry.title === 'string' ? cleanOneLine(entry.title) : '';
    const dueOn = typeof entry.dueOn === 'string' ? entry.dueOn.trim() : '';
    if (!isValidUuid(itemId) || seen.has(itemId) || title === '' || formatReminderDay(dueOn) === null) {
      continue;
    }
    seen.add(itemId);
    items.push({ itemId, title, dueOn });
  }
  return { meetingId, items };
}

export function buildReminderWordsInput(input: {
  late: ReminderLate;
  language: ReminderLanguage;
}):
  | { ok: true; payload: { late: ReminderLate; language: ReminderLanguage } }
  | { ok: false; reason: 'invalid-input' } {
  if (input.late !== 'days' && input.late !== 'week' && input.late !== 'weeks') {
    return { ok: false, reason: 'invalid-input' };
  }
  if (input.language !== 'vi' && input.language !== 'en') {
    return { ok: false, reason: 'invalid-input' };
  }
  return { ok: true, payload: { late: input.late, language: input.language } };
}

export function sanitizeReminderWording(raw: unknown): ReminderWording | null {
  if (!isRecord(raw)) return null;
  const ai = raw.ai;
  if (typeof ai !== 'string' || !(REMINDER_WORDS_AI_STATES as readonly string[]).includes(ai)) {
    return null;
  }
  const state = ai as ReminderWordsAiState;
  if (state !== 'used') {
    return { ai: state, words: null };
  }
  if (!isRecord(raw.words)) {
    return { ai: 'failed', words: null };
  }
  const greeting = typeof raw.words.greeting === 'string' ? cleanReminderLine(raw.words.greeting) : '';
  const closing = typeof raw.words.closing === 'string' ? cleanReminderLine(raw.words.closing) : '';
  if (
    greeting === '' ||
    closing === '' ||
    Array.from(greeting).length > REMINDER_GREETING_MAX ||
    Array.from(closing).length > REMINDER_CLOSING_MAX
  ) {
    return { ai: 'failed', words: null };
  }
  return { ai: 'used', words: { greeting, closing } };
}

// ---------------------------------------------------------------------------
// 2. Speaker Talk-Time & Speaking Style Card
// ---------------------------------------------------------------------------

export type SpeakingStyleStage = 'draft' | 'published';
export type SpeakingStyleSort = 'talkTime' | 'wpm' | 'fillers' | 'stretch';

export interface FillerCount {
  word: string;
  count: number;
}

export interface SpeakerStyle {
  speaker: string;
  seconds: number;
  words: number;
  wordsPerMinute: number | null;
  fillerWords: number;
  fillerShare: number;
  fillerTop: FillerCount[];
  longestStretchSeconds: number;
}

export interface SpeakingStyle {
  meetingId: string;
  stage: SpeakingStyleStage;
  speakers: SpeakerStyle[];
}

export interface SpeakerStyleWithShare {
  style: SpeakerStyle;
  talkShare: number;
}

export function canViewSpeakingStyleCard(input: {
  role: OrgRole;
  hasTranscript: boolean;
  accessRevoked?: boolean;
}): boolean {
  return input.role !== 'viewer' && input.hasTranscript && !input.accessRevoked;
}

function clampNonNegNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function clampNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function sanitizeSpeakingStyle(
  raw: unknown,
  expectedMeetingId: string,
): SpeakingStyle | null {
  if (!isRecord(raw)) return null;
  const rawMeetingId = typeof raw.meetingId === 'string' ? raw.meetingId.trim() : '';
  const meetingId = isValidUuid(rawMeetingId) ? rawMeetingId.toLowerCase() : expectedMeetingId.toLowerCase();
  if (!isValidUuid(meetingId)) return null;
  if (raw.stage !== 'draft' && raw.stage !== 'published') return null;
  if (!Array.isArray(raw.speakers)) return null;

  const speakers: SpeakerStyle[] = [];
  for (const entry of raw.speakers) {
    if (speakers.length >= SPEAKING_STYLE_SPEAKERS_MAX) break;
    if (!isRecord(entry)) continue;
    const rawSpeaker = typeof entry.speaker === 'string' ? cleanOneLine(entry.speaker) : '';
    const speaker = Array.from(rawSpeaker).slice(0, 200).join('');
    const seconds = clampNonNegNumber(entry.seconds);
    const words = clampNonNegInt(entry.words);
    const fillerWords = clampNonNegInt(entry.fillerWords);
    const rawShare = clampNonNegNumber(entry.fillerShare);
    const longestStretchSeconds = clampNonNegNumber(entry.longestStretchSeconds);
    if (
      seconds === null ||
      words === null ||
      fillerWords === null ||
      rawShare === null ||
      longestStretchSeconds === null
    ) {
      continue;
    }
    const fillerShare = Math.min(1, Math.max(0, rawShare));
    let wordsPerMinute: number | null = null;
    if (entry.wordsPerMinute !== null && entry.wordsPerMinute !== undefined) {
      const wpm = clampNonNegInt(entry.wordsPerMinute);
      if (wpm === null) continue;
      wordsPerMinute = wpm;
    }

    const fillerTop: FillerCount[] = [];
    if (Array.isArray(entry.fillerTop)) {
      for (const item of entry.fillerTop) {
        if (fillerTop.length >= SPEAKING_STYLE_TOP) break;
        if (!isRecord(item)) continue;
        const word = typeof item.word === 'string' ? cleanOneLine(item.word) : '';
        const count = clampNonNegInt(item.count);
        if (word === '' || Array.from(word).length > 40 || count === null || count < 1) continue;
        fillerTop.push({ word, count });
      }
    }

    speakers.push({
      speaker,
      seconds: Math.round(seconds * 10) / 10,
      words,
      wordsPerMinute,
      fillerWords,
      fillerShare,
      fillerTop,
      longestStretchSeconds: Math.round(longestStretchSeconds * 10) / 10,
    });
  }

  return {
    meetingId,
    stage: raw.stage,
    speakers,
  };
}

export function sortSpeakingStyleSpeakers(
  speakers: readonly SpeakerStyle[],
  sortBy: SpeakingStyleSort,
): SpeakerStyle[] {
  const copy = [...speakers];
  copy.sort((a, b) => {
    if (sortBy === 'wpm') {
      const aWpm = a.wordsPerMinute ?? -1;
      const bWpm = b.wordsPerMinute ?? -1;
      if (bWpm !== aWpm) return bWpm - aWpm;
    } else if (sortBy === 'fillers') {
      if (b.fillerShare !== a.fillerShare) return b.fillerShare - a.fillerShare;
      if (b.fillerWords !== a.fillerWords) return b.fillerWords - a.fillerWords;
    } else if (sortBy === 'stretch') {
      if (b.longestStretchSeconds !== a.longestStretchSeconds) {
        return b.longestStretchSeconds - a.longestStretchSeconds;
      }
    }
    if (b.seconds !== a.seconds) return b.seconds - a.seconds;
    return a.speaker.localeCompare(b.speaker);
  });
  return copy;
}

export function attachSpeakerTalkShares(
  speakers: readonly SpeakerStyle[],
): SpeakerStyleWithShare[] {
  const totalSeconds = speakers.reduce((sum, s) => sum + (s.seconds > 0 ? s.seconds : 0), 0);
  return speakers.map((style) => ({
    style,
    talkShare: totalSeconds > 0 ? Math.min(1, Math.max(0, style.seconds / totalSeconds)) : 0,
  }));
}

export function formatSpeakingClock(seconds: number): string {
  const whole = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatSpeakingPercent(share: number, locale: Locale): string {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(share) ? share : 0));
  try {
    return `${new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(clamped * 100)}%`;
  } catch {
    return `${(clamped * 100).toFixed(1)}%`;
  }
}

/**
 * Formats strictly factual speaking-style metrics for 1-tap copy or native share.
 * Contains zero scoring/judgment, zero transcript text, zero control/bidi chars, and zero raw UUIDs.
 */
export function formatSpeakingStylePlainText(input: {
  meetingTitle: string;
  style: SpeakingStyle;
  locale: Locale;
  sortBy?: SpeakingStyleSort;
}): string | null {
  if (input.style.speakers.length === 0) return null;
  const sorted = sortSpeakingStyleSpeakers(input.style.speakers, input.sortBy ?? 'talkTime');
  const withShares = attachSpeakerTalkShares(sorted);
  const isVi = input.locale === 'vi';
  const cleanTitle = stripRawUuids(cleanOneLine(input.meetingTitle));
  const heading = isVi ? 'Nhịp nói & phân bổ thời lượng' : 'Talk time & speaking pace';
  const stageLabel =
    input.style.stage === 'draft'
      ? isVi
        ? 'Bản nháp'
        : 'Draft'
      : isVi
        ? 'Đã xuất bản'
        : 'Published';

  const lines: string[] = [cleanTitle ? `${heading}: ${cleanTitle} (${stageLabel})` : `${heading} (${stageLabel})`];
  for (const { style, talkShare } of withShares) {
    const name = stripRawUuids(style.speaker) || (isVi ? 'Người nói' : 'Speaker');
    const talkTime = `${formatSpeakingClock(style.seconds)} (${formatSpeakingPercent(talkShare, input.locale)})`;
    const pace =
      style.wordsPerMinute === null
        ? isVi
          ? 'chưa đủ thời lượng'
          : 'not enough talk time'
        : isVi
          ? `${style.wordsPerMinute} từ/phút`
          : `${style.wordsPerMinute} wpm`;
    const fillers = isVi
      ? `${style.fillerWords} từ đệm (${formatSpeakingPercent(style.fillerShare, input.locale)})`
      : `${style.fillerWords} fillers (${formatSpeakingPercent(style.fillerShare, input.locale)})`;
    const topPart =
      style.fillerTop.length > 0
        ? ` [${style.fillerTop.map((f) => `${stripRawUuids(f.word)} x${f.count}`).join(', ')}]`
        : '';
    const stretch = isVi
      ? `đoạn dài nhất ${formatSpeakingClock(style.longestStretchSeconds)}`
      : `longest stretch ${formatSpeakingClock(style.longestStretchSeconds)}`;
    lines.push(`- ${name}: ${talkTime}, ${pace}, ${fillers}${topPart}, ${stretch}`);
  }
  lines.push(
    isVi
      ? 'Ghi chú: Số liệu khách quan đếm từ bản ghi chép, không chấm điểm cá nhân.'
      : 'Note: Factual counts from the transcript only, with no personal score or judgment.',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 3. Owner/Admin Meetings Governance (Org Glossary & Org Minutes Links)
// ---------------------------------------------------------------------------

export interface GlossaryTermView {
  id: string;
  term: string;
  createdAt: string;
  updatedAt: string;
}

export interface GlossaryTerms {
  terms: GlossaryTermView[];
}

export interface GlossaryDone {
  termId: string;
}

export type GlossaryTermProblemCode =
  | 'empty'
  | 'too-long'
  | 'control'
  | 'no-letter'
  | 'contact-or-url'
  | 'too-many-digits'
  | 'duplicate';

export interface OrgMinutesLinkItem {
  id: string;
  meetingId: string;
  meetingTitle: string | null;
  canOpenMeeting: boolean;
  createdByName: string | null;
  createdAt: string;
  expiresAt: string;
  views: number | null;
  firstViewedAt: string | null;
}

export interface OrgMinutesLinkList {
  items: OrgMinutesLinkItem[];
}

export interface OrgMinutesLinksGovernanceState {
  enabled: boolean;
  items: OrgMinutesLinkItem[];
}

export type OrgMinutesLinkFilter = 'all' | 'readable' | 'private';

/**
 * Strictly restricts Org Meetings Governance (Glossary + Org Minutes Links) to owner/admin.
 * Always false for `member` and `viewer`.
 */
export function canManageOrgMeetingsAdmin(input: { role: OrgRole }): boolean {
  return input.role === 'owner' || input.role === 'admin';
}

export function cleanGlossaryTermText(raw: string): string {
  return cleanOneLine(raw);
}

/**
 * Mirrors server `glossaryTermProblem` validation rules cleanly on client:
 * non-empty, <= 40 code points, no invisible/control/lone-surrogate chars, at least one letter,
 * no '@' / '://' / 'www.' after NFKC folding, and at most 4 Unicode decimal digits.
 */
export function glossaryTermProblem(term: string): Exclude<GlossaryTermProblemCode, 'duplicate'> | null {
  if (term === '') return 'empty';
  if (Array.from(term).length > GLOSSARY_TERM_MAX) return 'too-long';
  if (CONTROL_CHECK_RE.test(term)) return 'control';
  if (!/\p{L}/u.test(term)) return 'no-letter';
  const folded = term.normalize('NFKC');
  if (folded.includes('@') || /:\/\/|www\./i.test(folded)) return 'contact-or-url';
  if ((term.match(/\p{Nd}/gu) ?? []).length > GLOSSARY_TERM_DIGITS_MAX) return 'too-many-digits';
  return null;
}

export function validateGlossaryTermInput(
  raw: string,
  existingTerms: readonly GlossaryTermView[],
  excludeTermId?: string | null,
): { ok: true; term: string } | { ok: false; problem: GlossaryTermProblemCode } {
  const cleaned = cleanGlossaryTermText(raw);
  const problem = glossaryTermProblem(cleaned);
  if (problem !== null) {
    return { ok: false, problem };
  }
  const lowered = cleaned.toLowerCase();
  const excluded = excludeTermId ? excludeTermId.toLowerCase() : null;
  const duplicate = existingTerms.some(
    (entry) => entry.term.toLowerCase() === lowered && entry.id.toLowerCase() !== excluded,
  );
  if (duplicate) {
    return { ok: false, problem: 'duplicate' };
  }
  return { ok: true, term: cleaned };
}

export function buildGlossaryAddPayload(
  raw: string,
): { ok: true; payload: { term: string } } | { ok: false; problem: Exclude<GlossaryTermProblemCode, 'duplicate'> } {
  const cleaned = cleanGlossaryTermText(raw);
  const problem = glossaryTermProblem(cleaned);
  if (problem !== null) return { ok: false, problem };
  return { ok: true, payload: { term: cleaned } };
}

export function buildGlossaryUpdatePayload(input: {
  termId: string;
  term: string;
}):
  | { ok: true; payload: { termId: string; term: string } }
  | { ok: false; reason: 'invalid-input'; problem?: Exclude<GlossaryTermProblemCode, 'duplicate'> } {
  const termId = typeof input.termId === 'string' ? input.termId.trim().toLowerCase() : '';
  if (!isValidUuid(termId)) return { ok: false, reason: 'invalid-input' };
  const cleaned = cleanGlossaryTermText(input.term);
  const problem = glossaryTermProblem(cleaned);
  if (problem !== null) return { ok: false, reason: 'invalid-input', problem };
  return { ok: true, payload: { termId, term: cleaned } };
}

export function buildGlossaryRemovePayload(
  termId: string,
): { ok: true; payload: { termId: string } } | { ok: false; reason: 'invalid-input' } {
  const trimmed = typeof termId === 'string' ? termId.trim().toLowerCase() : '';
  if (!isValidUuid(trimmed)) return { ok: false, reason: 'invalid-input' };
  return { ok: true, payload: { termId: trimmed } };
}

export function sanitizeGlossaryTerms(raw: unknown): GlossaryTerms | null {
  if (!isRecord(raw) || !Array.isArray(raw.terms)) return null;
  const terms: GlossaryTermView[] = [];
  const seen = new Set<string>();
  for (const entry of raw.terms) {
    if (terms.length >= GLOSSARY_TERMS_MAX) break;
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
    const term = typeof entry.term === 'string' ? cleanGlossaryTermText(entry.term) : '';
    const createdAt = typeof entry.createdAt === 'string' ? entry.createdAt : '';
    const updatedAt = typeof entry.updatedAt === 'string' ? entry.updatedAt : '';
    if (!isValidUuid(id) || seen.has(id) || term === '' || !createdAt || !updatedAt) continue;
    seen.add(id);
    terms.push({ id, term, createdAt, updatedAt });
  }
  return { terms };
}

export function sanitizeGlossaryDone(raw: unknown): GlossaryDone | null {
  if (!isRecord(raw)) return null;
  const termId = typeof raw.termId === 'string' ? raw.termId.trim().toLowerCase() : '';
  if (!isValidUuid(termId)) return null;
  return { termId };
}

export function filterGlossaryTerms(
  terms: readonly GlossaryTermView[],
  query: string,
): GlossaryTermView[] {
  const needle = cleanOneLine(query).toLowerCase();
  if (needle === '') return [...terms];
  return terms.filter((entry) => entry.term.toLowerCase().includes(needle));
}

export function buildMinutesLinkSwitchSetPayload(enabled: boolean): { enabled: boolean } {
  return { enabled: Boolean(enabled) };
}

/**
 * Sanitizes `meetings.minutesLink.orgList` output while strictly enforcing RLS privacy:
 * whenever `canOpenMeeting === false`, `meetingTitle`, `views`, and `firstViewedAt` are forced to `null`
 * so hidden attendees-only meeting metadata is never fabricated or leaked.
 */
export function sanitizeOrgMinutesLinks(raw: unknown): OrgMinutesLinkList | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  const items: OrgMinutesLinkItem[] = [];
  const seen = new Set<string>();
  for (const entry of raw.items) {
    if (items.length >= ORG_MINUTES_LINKS_MAX) break;
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
    const meetingId = typeof entry.meetingId === 'string' ? entry.meetingId.trim().toLowerCase() : '';
    const createdAt = typeof entry.createdAt === 'string' ? entry.createdAt : '';
    const expiresAt = typeof entry.expiresAt === 'string' ? entry.expiresAt : '';
    if (!isValidUuid(id) || !isValidUuid(meetingId) || seen.has(id) || !createdAt || !expiresAt) {
      continue;
    }
    seen.add(id);
    const canOpenMeeting = entry.canOpenMeeting === true;
    const rawTitle =
      canOpenMeeting && typeof entry.meetingTitle === 'string'
        ? cleanOneLine(entry.meetingTitle)
        : null;
    const meetingTitle = rawTitle && rawTitle.length > 0 ? rawTitle : null;
    const rawCreator = typeof entry.createdByName === 'string' ? cleanOneLine(entry.createdByName) : '';
    const createdByName = rawCreator.length > 0 ? rawCreator : null;
    const rawViews = canOpenMeeting ? clampNonNegInt(entry.views) : null;
    const firstViewedAt =
      canOpenMeeting && typeof entry.firstViewedAt === 'string' && entry.firstViewedAt.length > 0
        ? entry.firstViewedAt
        : null;
    items.push({
      id,
      meetingId,
      meetingTitle: canOpenMeeting ? meetingTitle : null,
      canOpenMeeting,
      createdByName,
      createdAt,
      expiresAt,
      views: canOpenMeeting ? rawViews : null,
      firstViewedAt: canOpenMeeting ? firstViewedAt : null,
    });
  }
  return { items };
}

export function summarizeOrgMinutesLinks(items: readonly OrgMinutesLinkItem[]): {
  total: number;
  readable: number;
  privateCount: number;
} {
  let readable = 0;
  let privateCount = 0;
  for (const item of items) {
    if (item.canOpenMeeting && item.meetingTitle !== null) readable += 1;
    else privateCount += 1;
  }
  return { total: items.length, readable, privateCount };
}

export function filterOrgMinutesLinks(
  items: readonly OrgMinutesLinkItem[],
  filter: OrgMinutesLinkFilter,
): OrgMinutesLinkItem[] {
  if (filter === 'all') return [...items];
  if (filter === 'readable') {
    return items.filter((item) => item.canOpenMeeting && item.meetingTitle !== null);
  }
  return items.filter((item) => !item.canOpenMeeting || item.meetingTitle === null);
}
