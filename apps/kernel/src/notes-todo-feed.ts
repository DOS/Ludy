// SPDX-License-Identifier: AGPL-3.0-only
// The public side of a member's personal to-do ICS feed (#6752, ADR-0067 D-3): GET /cal/<token>.ics answers an
// RFC 5545 calendar subscription feed for Apple Calendar (webcal://) and Google Calendar ("From URL").
// Default generic SUMMARY masks private to-do titles unless include_titles was explicitly enabled.
import { sql } from 'kysely';
import { addTodoLocalDays } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { escapeText, foldLine, icsTime } from './calendar-feed.ts';
import { DEFAULT_BRAND_NAME } from './config.ts';
import { publicPageAllowed } from './public-page-gate.ts';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_UNTIMED_DURATION_MINUTES = 30;

export interface NotesTodoFeedEvent {
  id: string;
  dueOn: string;
  dueAt: string | null;
  durationMinutes: number | null;
  revision: number;
  title: string | null;
}

export interface NotesTodoFeed {
  slug: string;
  name: string;
  includeTitles: boolean;
  events: NotesTodoFeedEvent[];
}

export async function notesTodoFeed(runtime: Runtime, token: string): Promise<NotesTodoFeed | null> {
  if (!TOKEN.test(token)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'notes', kind: 'todo_feed' }, token))) return null;
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ feed: NotesTodoFeed | null }>`SELECT ludy_notes.todo_feed_events(${token}) AS feed`.execute(db);
    return rows[0]?.feed ?? null;
  });
}

const oneLine = (text: string) => [...text.replace(/\s+/g, ' ').trim()].slice(0, 200).join('');

export function renderTodoFeedIcs(
  feed: NotesTodoFeed,
  publicUrl: string,
  now: Date,
  brand = DEFAULT_BRAND_NAME,
  locale: 'vi' | 'en' = 'vi',
): string {
  const base = publicUrl.replace(/\/+$/, '');
  const stamp = icsTime(now);
  const url = `${base}/o/${feed.slug}/my-work`;
  const genericSummary = locale === 'en' ? 'Busy - Personal to-do' : 'Bận - Việc cá nhân';
  const calName = locale === 'en' ? `My work (${feed.name}) - ${brand}` : `Việc của tôi (${feed.name}) - ${brand}`;
  const openLine = locale === 'en' ? `Open in ${brand}: ${url}` : `Mở trong ${brand}: ${url}`;

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ludy//Todo feed//VI',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(calName)}`,
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
    'X-PUBLISHED-TTL:PT15M',
  ];

  for (const e of feed.events) {
    if (!DAY_RE.test(e.dueOn)) continue;
    const summary = feed.includeTitles ? oneLine(e.title ?? '') || genericSummary : genericSummary;
    const seq = Number.isInteger(e.revision) && e.revision >= 0 ? e.revision : 0;

    let timeLines: string[];
    let isTimed = false;
    if (e.dueAt === null) {
      const startDate = e.dueOn.replaceAll('-', '');
      const endDate = addTodoLocalDays(e.dueOn, 1).replaceAll('-', '');
      timeLines = [`DTSTART;VALUE=DATE:${startDate}`, `DTEND;VALUE=DATE:${endDate}`];
    } else {
      const start = new Date(e.dueAt);
      if (Number.isNaN(start.getTime())) continue;
      const durationMin =
        typeof e.durationMinutes === 'number' && Number.isInteger(e.durationMinutes) && e.durationMinutes > 0
          ? e.durationMinutes
          : DEFAULT_UNTIMED_DURATION_MINUTES;
      const end = new Date(start.getTime() + durationMin * 60_000);
      timeLines = [`DTSTART:${icsTime(start)}`, `DTEND:${icsTime(end)}`];
      isTimed = true;
    }

    const escapedSummary = escapeText(summary);
    const alarmLines = isTimed
      ? [
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER:-PT10M',
          `DESCRIPTION:${escapedSummary}`,
          'END:VALARM',
        ]
      : [];

    lines.push(
      'BEGIN:VEVENT',
      `UID:feed-todo-${e.id}@ludy`,
      `SEQUENCE:${seq}`,
      `DTSTAMP:${stamp}`,
      ...timeLines,
      `SUMMARY:${escapedSummary}`,
      `DESCRIPTION:${escapeText(openLine)}`,
      'STATUS:CONFIRMED',
      `URL:${url}`,
      ...alarmLines,
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldLine).join('\r\n')}\r\n`;
}
