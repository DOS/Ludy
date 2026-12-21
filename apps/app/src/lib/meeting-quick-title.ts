// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic quick-title formatter and upcoming unrecorded agenda normalizer for Web Meetings (#9655).
// Pure local helpers with zero AI calls; matches Ludy Desktop (#9486) and Chrome Extension timestamp format.
import type { AgendaEvent } from '@ludy/kernel-contract';

export const MAX_UPCOMING_QUICK_PICK = 5;
export const QUICK_TITLE_MAX_CHARS = 200;

const MAX_QUICK_PICK_LIMIT = 50;
const MAX_QUICK_PICK_SCAN = 500;
const MAX_TITLE_SCAN_CODE_POINTS = 4096;
const MAX_EVENT_ID_CHARS = 1024;
const MAX_JOIN_URL_CHARS = 4096;
const MAX_TIMESTAMP_CHARS = 64;
const MAX_LOCALE_CHARS = 64;
const MINUTE_MS = 60_000;
const ENGLISH_BCP47_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;
const GRAPHEME_SEGMENTER = new Intl.Segmenter('und', { granularity: 'grapheme' });

export type QuickTitleLocale = 'vi' | 'en';

export interface QuickPickAgendaEvent {
  readonly id: string;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly joinUrl: string | null;
  readonly invitees: number;
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0');
}

function isControlCode(code: number): boolean {
  return code <= 0x001f || (code >= 0x007f && code <= 0x009f);
}

function isBidiOrInvisibleOrSurrogate(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0x1d173 && code <= 0x1d17a) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x0020 ||
    (code >= 0x0009 && code <= 0x000d) ||
    code === 0x0085 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function hasUnsafeRawChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isControlCode(code) || isBidiOrInvisibleOrSurrogate(code) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function stripUnsafeIdentifierChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isControlCode(code) || isBidiOrInvisibleOrSurrogate(code) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    out += ch;
  }
  return out;
}

function hasVisibleIdentifierChar(value: string): boolean {
  let scanned = 0;
  for (const ch of value) {
    if (scanned >= MAX_EVENT_ID_CHARS) return false;
    scanned += 1;
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (
      isControlCode(code) ||
      isBidiOrInvisibleOrSurrogate(code) ||
      isWhitespaceCode(code)
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function countCodePoints(value: string): number {
  let count = 0;
  for (const _ of value) {
    count += 1;
  }
  return count;
}

function toValidDate(now: unknown): Date {
  if (!(now instanceof Date)) return new Date();
  try {
    return Number.isFinite(now.getTime()) ? now : new Date();
  } catch {
    return new Date();
  }
}

function sanitizeMaxCodePoints(maxCodePoints: number): number {
  if (typeof maxCodePoints !== 'number' || Number.isNaN(maxCodePoints) || maxCodePoints <= 0) {
    return 0;
  }
  if (!Number.isFinite(maxCodePoints)) {
    return QUICK_TITLE_MAX_CHARS;
  }
  return Math.min(Math.floor(maxCodePoints), QUICK_TITLE_MAX_CHARS);
}

function sanitizeQuickPickLimit(limit: number): number {
  if (typeof limit !== 'number' || Number.isNaN(limit) || limit <= 0) {
    return 0;
  }
  if (!Number.isFinite(limit)) {
    return MAX_QUICK_PICK_LIMIT;
  }
  return Math.min(Math.floor(limit), MAX_QUICK_PICK_LIMIT);
}

function sanitizeJoinUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_JOIN_URL_CHARS) return null;
  if (hasUnsafeRawChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    if (parsed.hostname === '') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function sanitizeTimestamp(raw: unknown): { value: string; ms: number } {
  if (typeof raw !== 'string') return { value: '', ms: Number.POSITIVE_INFINITY };
  if (raw.length === 0 || raw.length > MAX_TIMESTAMP_CHARS) {
    return { value: '', ms: Number.POSITIVE_INFINITY };
  }
  if (hasUnsafeRawChars(raw)) return { value: '', ms: Number.POSITIVE_INFINITY };
  const trimmed = raw.trim();
  if (trimmed === '') return { value: '', ms: Number.POSITIVE_INFINITY };
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return { value: '', ms: Number.POSITIVE_INFINITY };

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return { value: '', ms: Number.POSITIVE_INFINITY };
  }

  let offsetMs = 0;
  if (match[8] !== undefined && match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) {
      return { value: '', ms: Number.POSITIVE_INFINITY };
    }
    const sign = match[8] === '+' ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * MINUTE_MS;
  }

  const fracMs = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'));
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(hour, minute, second, fracMs);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return { value: '', ms: Number.POSITIVE_INFINITY };
  }

  const ms = probe.getTime() - offsetMs;
  if (!Number.isFinite(ms)) return { value: '', ms: Number.POSITIVE_INFINITY };
  return { value: trimmed, ms };
}

/** Normalizes any BCP-47 locale tag to `vi` or `en` for quick meeting titles. */
export function resolveQuickTitleLocale(locale: string | null | undefined): QuickTitleLocale {
  if (typeof locale !== 'string') return 'vi';
  if (locale.length === 0 || locale.length > MAX_LOCALE_CHARS) return 'vi';
  if (hasUnsafeRawChars(locale)) return 'vi';
  const normalized = locale.trim();
  if (normalized !== '' && ENGLISH_BCP47_RE.test(normalized)) return 'en';
  return 'vi';
}

/** Formats local `HH:mm DD/MM` stamp matching Desktop (#9486) and Extension quick titles. */
export function formatMeetingQuickStamp(now: Date = new Date()): string {
  const valid = toValidDate(now);
  return `${twoDigits(valid.getHours())}:${twoDigits(valid.getMinutes())} ${twoDigits(valid.getDate())}/${twoDigits(valid.getMonth() + 1)}`;
}

/** Generates a deterministic localized meeting title (`Cuộc họp HH:mm DD/MM` or `Meeting HH:mm DD/MM`). */
export function formatQuickMeetingTitle(
  locale: string | null | undefined = 'vi',
  now: Date = new Date(),
): string {
  const stamp = formatMeetingQuickStamp(now);
  return resolveQuickTitleLocale(locale) === 'en' ? `Meeting ${stamp}` : `Cuộc họp ${stamp}`;
}

/** Trims, strips control/bidi/invisible/lone-surrogate chars, collapses whitespace, normalizes to NFC, and clamps on grapheme boundaries. */
export function clampMeetingTitle(
  raw: string | null | undefined,
  maxCodePoints: number = QUICK_TITLE_MAX_CHARS,
): string {
  if (typeof raw !== 'string') return '';
  const limit = sanitizeMaxCodePoints(maxCodePoints);
  if (limit <= 0) return '';

  let cleaned = '';
  let scanned = 0;
  let pendingSpace = false;

  for (const ch of raw) {
    if (scanned >= MAX_TITLE_SCAN_CODE_POINTS) break;
    scanned += 1;
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isBidiOrInvisibleOrSurrogate(code)) continue;
    if (isWhitespaceCode(code)) {
      if (cleaned !== '') pendingSpace = true;
      continue;
    }
    if (isControlCode(code)) continue;
    if (pendingSpace) {
      cleaned += ' ';
      pendingSpace = false;
    }
    cleaned += ch;
  }

  if (cleaned === '') return '';
  const normalized = cleaned.normalize('NFC');

  let out = '';
  let count = 0;
  for (const { segment } of GRAPHEME_SEGMENTER.segment(normalized)) {
    const segmentCodePoints = countCodePoints(segment);
    if (count + segmentCodePoints > limit) break;
    out += segment;
    count += segmentCodePoints;
    if (count >= limit) break;
  }

  return out.trimEnd();
}

/**
 * Selects up to `limit` upcoming unrecorded calendar events for the /meetings/record quick-pick strip.
 * Excludes already-recorded events (`meetingId` set), deduplicates by event ID, normalizes titles,
 * validates join URLs and timestamps, and orders chronologically by `startsAt`.
 */
export function selectUpcomingQuickPickEvents(
  events: readonly AgendaEvent[] | null | undefined,
  limit: number = MAX_UPCOMING_QUICK_PICK,
): QuickPickAgendaEvent[] {
  const safeLimit = sanitizeQuickPickLimit(limit);
  if (!Array.isArray(events) || safeLimit <= 0) return [];
  const scanCount = Math.min(events.length, MAX_QUICK_PICK_SCAN);
  const seen = new Set<string>();
  const indexed: Array<{ event: QuickPickAgendaEvent; sortMs: number; order: number }> = [];

  for (let i = 0; i < scanCount; i += 1) {
    let rawId: unknown;
    let rawMeetingId: unknown;
    let rawStartsAt: unknown;
    let rawEndsAt: unknown;
    let rawTitle: unknown;
    let rawJoinUrl: unknown;
    let rawInvitees: unknown;
    try {
      const raw = events[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      rawId = raw.id;
      rawMeetingId = raw.meetingId;
      rawStartsAt = raw.startsAt;
      rawEndsAt = raw.endsAt;
      rawTitle = raw.title;
      rawJoinUrl = raw.joinUrl;
      rawInvitees = raw.invitees;
    } catch {
      continue;
    }

    if (typeof rawId !== 'string' || rawId.length > MAX_EVENT_ID_CHARS) continue;
    const id = stripUnsafeIdentifierChars(rawId).trim().normalize('NFC');
    if (id === '') continue;
    if (typeof rawMeetingId === 'string' && hasVisibleIdentifierChar(rawMeetingId)) continue;
    const dedupeKey = id.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const start = sanitizeTimestamp(rawStartsAt);
    const end = sanitizeTimestamp(rawEndsAt);
    const endsAt =
      Number.isFinite(start.ms) && Number.isFinite(end.ms) && end.ms < start.ms ? '' : end.value;
    const invitees =
      typeof rawInvitees === 'number' && Number.isFinite(rawInvitees) && rawInvitees > 0
        ? Math.min(Math.floor(rawInvitees), Number.MAX_SAFE_INTEGER)
        : 0;

    indexed.push({
      event: {
        id,
        title: clampMeetingTitle(typeof rawTitle === 'string' ? rawTitle : ''),
        startsAt: start.value,
        endsAt,
        joinUrl: sanitizeJoinUrl(rawJoinUrl),
        invitees,
      },
      sortMs: start.ms,
      order: i,
    });
  }

  indexed.sort((a, b) => (a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.order - b.order));
  return indexed.slice(0, safeLimit).map((entry) => entry.event);
}
