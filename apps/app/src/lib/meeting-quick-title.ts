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
const ENGLISH_BCP47_RE = /^en(?:[-_][a-z0-9]{1,8})*$/i;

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
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff ||
    (code >= 0xd800 && code <= 0xdfff)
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
  if (value.length > MAX_EVENT_ID_CHARS) return true;
  for (const ch of value) {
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
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return { value: '', ms: Number.POSITIVE_INFINITY };
  return { value: trimmed, ms: parsed };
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

/** Trims, strips control/bidi/invisible/lone-surrogate chars, collapses whitespace, and clamps by code points. */
export function clampMeetingTitle(
  raw: string | null | undefined,
  maxCodePoints: number = QUICK_TITLE_MAX_CHARS,
): string {
  if (typeof raw !== 'string') return '';
  const limit = sanitizeMaxCodePoints(maxCodePoints);
  if (limit <= 0) return '';

  let out = '';
  let count = 0;
  let scanned = 0;
  let pendingSpace = false;

  for (const ch of raw) {
    if (scanned >= MAX_TITLE_SCAN_CODE_POINTS) break;
    scanned += 1;
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isBidiOrInvisibleOrSurrogate(code)) continue;
    if (isWhitespaceCode(code)) {
      if (count > 0) pendingSpace = true;
      continue;
    }
    if (isControlCode(code)) continue;
    if (pendingSpace) {
      if (count + 1 >= limit) break;
      out += ' ';
      count += 1;
      pendingSpace = false;
    }
    out += ch;
    count += 1;
    if (count >= limit) break;
  }

  return out;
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
    const raw = events[i];
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id.length > MAX_EVENT_ID_CHARS) continue;
    const id = stripUnsafeIdentifierChars(raw.id).trim().normalize('NFC');
    if (id === '') continue;
    if (typeof raw.meetingId === 'string' && hasVisibleIdentifierChar(raw.meetingId)) continue;
    const dedupeKey = id.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const start = sanitizeTimestamp(raw.startsAt);
    const end = sanitizeTimestamp(raw.endsAt);
    const invitees =
      typeof raw.invitees === 'number' && Number.isFinite(raw.invitees) && raw.invitees > 0
        ? Math.min(Math.floor(raw.invitees), Number.MAX_SAFE_INTEGER)
        : 0;

    indexed.push({
      event: {
        id,
        title: clampMeetingTitle(raw.title),
        startsAt: start.value,
        endsAt: end.value,
        joinUrl: sanitizeJoinUrl(raw.joinUrl),
        invitees,
      },
      sortMs: start.ms,
      order: i,
    });
  }

  indexed.sort((a, b) => (a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.order - b.order));
  return indexed.slice(0, safeLimit).map((entry) => entry.event);
}
