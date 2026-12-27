// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-3 (#12705, docs/plan/payroll.md Section 46):
// Sanitized client-side RFC 5545 `.ics` export for the Team Out-of-Office Calendar.
// Strictly exports neutral OOO / Business Trip blocks only: ZERO reason, medical/BHXH,
// leave kind details, decision notes, salary, or PII fields.
import type { HrTeamLeaveCalendarEntry } from '@ludy/kernel-contract';

const CRLF = '\r\n';
const MAX_OCTETS = 75;
const UTF8_ENCODER = new TextEncoder();

/** Escapes RFC 5545 TEXT property values (Section 3.3.11). */
export function escapeIcsText(value: string): string {
  return value
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .replaceAll('\\', '\\\\')
    .replaceAll(';', '\\;')
    .replaceAll(',', '\\,')
    .replaceAll('\n', '\\n');
}

/** Folds an iCalendar content line at <= 75 UTF-8 octets using CRLF + single space (RFC 5545 Section 3.1). */
export function foldIcsLine(line: string): string {
  if (UTF8_ENCODER.encode(line).length <= MAX_OCTETS) return line;

  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  let limit = MAX_OCTETS;

  for (const ch of line) {
    const chBytes = UTF8_ENCODER.encode(ch).length;
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      // Continuation lines start with a single leading space (1 octet).
      limit = MAX_OCTETS - 1;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join(`${CRLF} `);
}

/** Returns the next calendar date (`YYYY-MM-DD`) in UTC for RFC 5545 exclusive `DTEND;VALUE=DATE`. */
export function nextLocalDateIso(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return dt.toISOString().slice(0, 10);
}

function toIcsDateValue(isoDate: string): string {
  return isoDate.replaceAll('-', '');
}

function formatUtcStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

export interface BuildLeaveCalendarIcsInput {
  entries: readonly HrTeamLeaveCalendarEntry[];
  calendarName?: string;
  prodId?: string;
  dtStamp?: string;
  lang?: 'vi' | 'en';
}

/**
 * Builds a sanitized RFC 5545 VCALENDAR string containing ONLY approved out-of-office blocks.
 * Deliberately ignores `entry.kind`, `entry.reason`, medical/BHXH details, and pending/rejected rows
 * so exporting or subscribing never leaks sensitive HR data.
 */
export function buildLeaveCalendarIcs(input: BuildLeaveCalendarIcsInput): string {
  const lang = input.lang ?? 'en';
  const prodId = input.prodId ?? '-//Ludy//Team OOO Calendar//EN';
  const calendarName =
    input.calendarName ?? (lang === 'vi' ? 'Lịch vắng mặt đội ngũ' : 'Team Out-of-Office Calendar');
  const dtStamp = input.dtStamp ?? formatUtcStamp(new Date());

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${escapeIcsText(prodId)}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
  ];

  // Export strictly approved OOO entries only; sort deterministically by startOn then id.
  const approvedEntries = input.entries
    .filter((entry) => entry.status === 'approved')
    .slice()
    .sort((a, b) => a.startOn.localeCompare(b.startOn) || a.id.localeCompare(b.id));

  for (const entry of approvedEntries) {
    const neutralLabel =
      entry.source === 'trip'
        ? lang === 'vi'
          ? 'Công tác'
          : 'Business Trip'
        : lang === 'vi'
          ? 'Vắng mặt (OOO)'
          : 'Out of office';
    const summary = `${entry.employeeName.trim()} - ${neutralLabel}`;
    const dtStart = toIcsDateValue(entry.startOn);
    const dtEndExclusive = toIcsDateValue(nextLocalDateIso(entry.endOn));
    const category = entry.source === 'trip' ? 'BUSINESS-TRIP' : 'OUT-OF-OFFICE';

    lines.push(
      'BEGIN:VEVENT',
      `UID:ludy-ooo-${entry.id}@ludy.app`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART;VALUE=DATE:${dtStart}`,
      `DTEND;VALUE=DATE:${dtEndExclusive}`,
      `SUMMARY:${escapeIcsText(summary)}`,
      `CATEGORIES:${category}`,
      'STATUS:CONFIRMED',
      'TRANSP:OPAQUE',
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join(CRLF)}${CRLF}`;
}

/** Triggers a browser download of the generated `.ics` calendar file. */
export function downloadLeaveCalendarIcs(icsContent: string, filename: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
