// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic quick-title formatter and upcoming unrecorded agenda normalizer for Web Meetings (#9655).
// Pure local helpers with zero AI calls; matches Ludy Desktop (#9486) and Chrome Extension timestamp format.
import type { AgendaEvent } from '@ludy/kernel-contract';

export const MAX_UPCOMING_QUICK_PICK = 5;
export const QUICK_TITLE_MAX_CHARS = 200;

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

/** Normalizes any BCP-47 locale tag to `vi` or `en` for quick meeting titles. */
export function resolveQuickTitleLocale(locale: string | null | undefined): QuickTitleLocale {
  const normalized = locale?.trim();
  if (normalized && /^en([-_]|$)/i.test(normalized)) return 'en';
  return 'vi';
}

/** Formats local `HH:mm DD/MM` stamp matching Desktop (#9486) and Extension quick titles. */
export function formatMeetingQuickStamp(now: Date = new Date()): string {
  const valid = Number.isNaN(now.getTime()) ? new Date() : now;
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

/** Trims and clamps a meeting title by Unicode code points so surrogate pairs are never split. */
export function clampMeetingTitle(
  raw: string | null | undefined,
  maxCodePoints: number = QUICK_TITLE_MAX_CHARS,
): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '' || maxCodePoints <= 0) return '';
  const chars = Array.from(trimmed);
  return chars.length <= maxCodePoints ? trimmed : chars.slice(0, maxCodePoints).join('');
}

/**
 * Selects up to `limit` upcoming unrecorded calendar events for the /meetings/record quick-pick strip.
 * Excludes already-recorded events (`meetingId` set), deduplicates by event ID, normalizes titles,
 * and orders chronologically by `startsAt`.
 */
export function selectUpcomingQuickPickEvents(
  events: readonly AgendaEvent[] | null | undefined,
  limit: number = MAX_UPCOMING_QUICK_PICK,
): QuickPickAgendaEvent[] {
  if (!Array.isArray(events) || limit <= 0) return [];
  const seen = new Set<string>();
  const indexed: Array<{ event: QuickPickAgendaEvent; sortMs: number; order: number }> = [];

  for (let i = 0; i < events.length; i += 1) {
    const raw = events[i];
    if (!raw || typeof raw.id !== 'string') continue;
    const id = raw.id.trim();
    if (id === '') continue;
    if (typeof raw.meetingId === 'string' && raw.meetingId.trim() !== '') continue;
    const dedupeKey = id.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const startsAt = typeof raw.startsAt === 'string' ? raw.startsAt : '';
    const endsAt = typeof raw.endsAt === 'string' ? raw.endsAt : '';
    const parsedStart = Date.parse(startsAt);
    const sortMs = Number.isFinite(parsedStart) ? parsedStart : Number.POSITIVE_INFINITY;
    const invitees =
      typeof raw.invitees === 'number' && Number.isFinite(raw.invitees) && raw.invitees > 0
        ? Math.floor(raw.invitees)
        : 0;

    indexed.push({
      event: {
        id,
        title: clampMeetingTitle(raw.title),
        startsAt,
        endsAt,
        joinUrl: typeof raw.joinUrl === 'string' && raw.joinUrl.trim() !== '' ? raw.joinUrl : null,
        invitees,
      },
      sortMs,
      order: i,
    });
  }

  indexed.sort((a, b) => (a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.order - b.order));
  return indexed.slice(0, limit).map((entry) => entry.event);
}
