// SPDX-License-Identifier: AGPL-3.0-only
// Zero-setup client-side calendar export helpers for personal to-dos (Wave 15H Slice 1, #7761):
// Generates Google Calendar TEMPLATE URLs and single-event RFC 5545 .ics downloads (Apple Calendar / Outlook)
// strictly in the signed-in owner's browser with zero OAuth or public feed setup.
import { DEFAULT_TIME_ZONE, addTodoLocalDays, isTimeZone, zonedInstant } from '@ludy/kernel-contract';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DEFAULT_DURATION_MINUTES = 30;
const DEFAULT_REMINDER_MINUTES = 10;
const MAX_SUMMARY_CHARS = 200;
const MAX_DETAILS_CHARS = 1000;
const MAX_ICS_LINE_OCTETS = 75;
const UTF8 = new TextEncoder();

export interface ExportableTodo {
  id: string;
  title: string;
  dueOn: string | null;
  dueAt: string | null;
  dueTime?: string | null | undefined;
  durationMinutes: number | null;
  timeZone?: string | null | undefined;
  details?: string | null | undefined;
}

export interface TodoCalendarExportOptions {
  openUrl?: string | undefined;
  details?: string | undefined;
  now?: Date | undefined;
  reminderMinutes?: number | undefined;
}

type ResolvedTodoSchedule =
  | { kind: 'timed'; start: Date; end: Date }
  | { kind: 'allDay'; startDate: string; endDate: string };

const pad2 = (n: number) => String(n).padStart(2, '0');

function icsUtcTime(date: Date): string {
  return (
    `${date.getUTCFullYear()}${pad2(date.getUTCMonth() + 1)}${pad2(date.getUTCDate())}` +
    `T${pad2(date.getUTCHours())}${pad2(date.getUTCMinutes())}${pad2(date.getUTCSeconds())}Z`
  );
}

function oneLine(text: string): string {
  return [...text.replace(/\s+/g, ' ').trim()].slice(0, MAX_SUMMARY_CHARS).join('');
}

function sanitizeSafeHttpUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\r\n\p{Cc}]/gu, '').trim();
  if (!/^https?:\/\//i.test(cleaned)) return null;
  return cleaned;
}

function resolveSchedule(todo: ExportableTodo): ResolvedTodoSchedule | null {
  const durationMinutes =
    typeof todo.durationMinutes === 'number' && Number.isInteger(todo.durationMinutes) && todo.durationMinutes > 0
      ? todo.durationMinutes
      : DEFAULT_DURATION_MINUTES;

  if (todo.dueAt !== null) {
    const start = new Date(todo.dueAt);
    if (!Number.isNaN(start.getTime())) {
      return {
        kind: 'timed',
        start,
        end: new Date(start.getTime() + durationMinutes * 60_000),
      };
    }
  }

  if (todo.dueOn !== null && DAY_RE.test(todo.dueOn)) {
    const timeMatch = todo.dueTime ? TIME_RE.exec(todo.dueTime) : null;
    if (timeMatch) {
      const minutesFromMidnight = Number(timeMatch[1]) * 60 + Number(timeMatch[2]);
      const zone = todo.timeZone && isTimeZone(todo.timeZone) ? todo.timeZone : DEFAULT_TIME_ZONE;
      const startMs = zonedInstant(zone, todo.dueOn, minutesFromMidnight);
      return {
        kind: 'timed',
        start: new Date(startMs),
        end: new Date(startMs + durationMinutes * 60_000),
      };
    }
    return {
      kind: 'allDay',
      startDate: todo.dueOn.replaceAll('-', ''),
      endDate: addTodoLocalDays(todo.dueOn, 1).replaceAll('-', ''),
    };
  }

  return null;
}

function buildDescriptionText(todo: ExportableTodo, opts?: TodoCalendarExportOptions): string {
  const rawDetails = (opts?.details ?? todo.details ?? '').trim();
  const cappedDetails = rawDetails ? [...rawDetails].slice(0, MAX_DETAILS_CHARS).join('') : '';
  const openUrl = sanitizeSafeHttpUrl(opts?.openUrl);
  return [cappedDetails, openUrl].filter((part): part is string => Boolean(part)).join('\n\n');
}

// RFC 5545 section 3.3.11 TEXT escaping: backslash, semicolon, comma, and line breaks; drop other control chars.
function escapeIcsText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/\p{Cc}/gu, (c) => (c === '\t' ? c : ''));
}

// RFC 5545 section 3.1 line folding at 75 UTF-8 octets without splitting multi-byte code points.
function foldIcsLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let octets = 0;
  for (const ch of line) {
    const size = UTF8.encode(ch).length;
    if (octets + size > MAX_ICS_LINE_OCTETS) {
      out.push(current);
      current = ' ';
      octets = 1;
    }
    current += ch;
    octets += size;
  }
  out.push(current);
  return out.join('\r\n');
}

function sanitizeUidToken(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9_-]/g, '');
  return clean || 'todo';
}

/** Builds a zero-setup Google Calendar TEMPLATE URL for a timed or dated all-day to-do, or null when undated. */
export function buildGoogleCalendarTodoUrl(todo: ExportableTodo, opts?: TodoCalendarExportOptions): string | null {
  const schedule = resolveSchedule(todo);
  if (!schedule) return null;

  const dates =
    schedule.kind === 'timed'
      ? `${icsUtcTime(schedule.start)}/${icsUtcTime(schedule.end)}`
      : `${schedule.startDate}/${schedule.endDate}`;

  const url = new URL('https://calendar.google.com/calendar/render');
  url.searchParams.set('action', 'TEMPLATE');
  url.searchParams.set('text', oneLine(todo.title) || 'Ludy to-do');
  url.searchParams.set('dates', dates);
  const detailsText = buildDescriptionText(todo, opts);
  if (detailsText) {
    url.searchParams.set('details', detailsText);
  }
  return url.toString();
}

/** Builds a single-event RFC 5545 .ics payload for Apple Calendar / Outlook import, or null when undated. */
export function buildSingleTodoIcs(todo: ExportableTodo, opts?: TodoCalendarExportOptions): string | null {
  const schedule = resolveSchedule(todo);
  if (!schedule) return null;

  const summary = oneLine(todo.title) || 'Ludy to-do';
  const escapedSummary = escapeIcsText(summary);
  const stamp = icsUtcTime(opts?.now ?? new Date());
  const uidToken = sanitizeUidToken(todo.id);
  const description = buildDescriptionText(todo, opts);
  const openUrl = sanitizeSafeHttpUrl(opts?.openUrl);
  const reminderMinutes =
    typeof opts?.reminderMinutes === 'number' && Number.isInteger(opts.reminderMinutes) && opts.reminderMinutes > 0
      ? opts.reminderMinutes
      : DEFAULT_REMINDER_MINUTES;

  const timeLines =
    schedule.kind === 'timed'
      ? [`DTSTART:${icsUtcTime(schedule.start)}`, `DTEND:${icsUtcTime(schedule.end)}`]
      : [`DTSTART;VALUE=DATE:${schedule.startDate}`, `DTEND;VALUE=DATE:${schedule.endDate}`];

  const alarmLines =
    schedule.kind === 'timed'
      ? [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          `TRIGGER:-PT${reminderMinutes}M`,
          `DESCRIPTION:${escapedSummary}`,
          'END:VALARM',
        ]
      : [];

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ludy//Personal Todo Export//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:ludy-todo-${uidToken}@ludy`,
    `DTSTAMP:${stamp}`,
    ...timeLines,
    `SUMMARY:${escapedSummary}`,
    ...(description ? [`DESCRIPTION:${escapeIcsText(description)}`] : []),
    'STATUS:CONFIRMED',
    ...(openUrl ? [`URL:${openUrl}`] : []),
    ...alarmLines,
    'END:VEVENT',
    'END:VCALENDAR',
  ];

  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

/** Triggers a browser download of `ludy-todo-<id-prefix>.ics` for instant Apple Calendar / Outlook import. */
export function downloadSingleTodoIcs(todo: ExportableTodo, opts?: TodoCalendarExportOptions): boolean {
  const ics = buildSingleTodoIcs(todo, opts);
  if (!ics || typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return false;
  }

  const prefix = sanitizeUidToken(todo.id).slice(0, 12);
  const filename = `ludy-todo-${prefix}.ics`;
  const blob = new Blob([ics], { type: 'text/calendar;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    document.body.removeChild(anchor);
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    } else {
      URL.revokeObjectURL(objectUrl);
    }
  }
  return true;
}
