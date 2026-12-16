// SPDX-License-Identifier: AGPL-3.0-only
// Project Calendar .ics / webcal:// subscription feed and 1-click snapshot export contract (#9409, Refs #9407, ADR-0037).
// Includes pure RFC 5545 escaping, 75-octet UTF-8 line folding, deterministic UIDs, VALARM -PT10M, and privacy masking
// shared across server feed rendering and browser 1-click .ics snapshot download.
import { z } from 'zod';
import { addTodoLocalDays } from './notes.ts';
import { zId } from './schemas.ts';

export const PROJECT_CALENDAR_FEED_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ICS_LINE_OCTETS = 75;
const MAX_SUMMARY_CHARS = 200;
const TASK_EVENT_DURATION_MINUTES = 15;
const UTF8_ENCODER = new TextEncoder();

export interface ProjectCalendarFeedGetInput {
  projectId: string;
}
export const zProjectCalendarFeedGetInput: z.ZodType<ProjectCalendarFeedGetInput, ProjectCalendarFeedGetInput> =
  z.strictObject({
    projectId: zId,
  });

export interface ProjectCalendarFeedView {
  id: string;
  projectId: string;
  privacyMasked: boolean;
  includeMilestones: boolean;
  includeTasks: boolean;
  createdAt: string;
  updatedAt: string;
}
export const zProjectCalendarFeedView: z.ZodType<ProjectCalendarFeedView, ProjectCalendarFeedView> = z.object({
  id: zId,
  projectId: zId,
  privacyMasked: z.boolean(),
  includeMilestones: z.boolean(),
  includeTasks: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectCalendarFeedUpsertInput {
  projectId: string;
  privacyMasked?: boolean | undefined;
  includeMilestones?: boolean | undefined;
  includeTasks?: boolean | undefined;
}
export const zProjectCalendarFeedUpsertInput: z.ZodType<
  ProjectCalendarFeedUpsertInput,
  ProjectCalendarFeedUpsertInput
> = z.strictObject({
  projectId: zId,
  privacyMasked: z.boolean().optional(),
  includeMilestones: z.boolean().optional(),
  includeTasks: z.boolean().optional(),
});

export interface ProjectCalendarFeedUpsertResult {
  feed: ProjectCalendarFeedView;
  token: string | null;
}
export const zProjectCalendarFeedUpsertResult: z.ZodType<
  ProjectCalendarFeedUpsertResult,
  ProjectCalendarFeedUpsertResult
> = z.object({
  feed: zProjectCalendarFeedView,
  token: z.string().nullable(),
});

export interface ProjectCalendarFeedRotateInput {
  projectId: string;
  privacyMasked?: boolean | undefined;
  includeMilestones?: boolean | undefined;
  includeTasks?: boolean | undefined;
}
export const zProjectCalendarFeedRotateInput: z.ZodType<
  ProjectCalendarFeedRotateInput,
  ProjectCalendarFeedRotateInput
> = z.strictObject({
  projectId: zId,
  privacyMasked: z.boolean().optional(),
  includeMilestones: z.boolean().optional(),
  includeTasks: z.boolean().optional(),
});

export interface ProjectCalendarFeedRotateResult {
  feed: ProjectCalendarFeedView;
  token: string;
}
export const zProjectCalendarFeedRotateResult: z.ZodType<
  ProjectCalendarFeedRotateResult,
  ProjectCalendarFeedRotateResult
> = z.object({
  feed: zProjectCalendarFeedView,
  token: z.string(),
});

export interface ProjectCalendarFeedRevokeInput {
  projectId: string;
}
export const zProjectCalendarFeedRevokeInput: z.ZodType<
  ProjectCalendarFeedRevokeInput,
  ProjectCalendarFeedRevokeInput
> = z.strictObject({
  projectId: zId,
});

export interface ProjectCalendarFeedRevokeResult {
  revoked: boolean;
}
export const zProjectCalendarFeedRevokeResult: z.ZodType<
  ProjectCalendarFeedRevokeResult,
  ProjectCalendarFeedRevokeResult
> = z.object({
  revoked: z.boolean(),
});

export interface ProjectCalendarIcsMilestone {
  id: string;
  targetOn: string;
  status: string;
  name: string | null;
}

export interface ProjectCalendarIcsTask {
  id: string;
  due: string;
  status: string;
  priority?: string | null | undefined;
  title: string | null;
}

export interface ProjectCalendarIcsInput {
  slug?: string | null | undefined;
  projectId: string;
  projectName: string | null;
  privacyMasked: boolean;
  includeMilestones: boolean;
  includeTasks: boolean;
  milestones: readonly ProjectCalendarIcsMilestone[];
  tasks: readonly ProjectCalendarIcsTask[];
}

export interface RenderProjectCalendarIcsOptions {
  publicUrl: string;
  now: Date;
  brand?: string | undefined;
  locale?: 'vi' | 'en' | undefined;
  uidPrefix?: 'feed' | 'snap' | undefined;
}

const oneLine = (text: string): string =>
  [...text.replace(/\s+/g, ' ').trim()].slice(0, MAX_SUMMARY_CHARS).join('');

function sanitizeUidPart(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, '');
  return cleaned || 'item';
}

function sanitizeSafeHttpBase(raw: string): string | null {
  const cleaned = raw.replace(/[\r\n\p{Cc}]/gu, '').replace(/\/+$/, '').trim();
  if (!/^https?:\/\//i.test(cleaned)) return null;
  return cleaned;
}

/** RFC 5545 section 3.3.11 TEXT escaping: backslash, semicolon, comma, and line breaks; drop other control chars. */
export function escapeProjectIcsText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/\p{Cc}/gu, (c) => (c === '\t' ? c : ''));
}

/** RFC 5545 section 3.1 line folding at 75 UTF-8 octets without splitting multi-byte code points. */
export function foldProjectIcsLine(line: string): string {
  const out: string[] = [];
  let current = '';
  let octets = 0;
  for (const ch of line) {
    const size = UTF8_ENCODER.encode(ch).length;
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

/** UTC basic iCalendar timestamp: YYYYMMDDTHHMMSSZ. */
export function formatProjectIcsUtcTime(at: Date): string {
  return at.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
}

/** Builds a valid RFC 5545 iCalendar document for project milestones and scheduled tasks. */
export function buildProjectCalendarIcs(
  input: ProjectCalendarIcsInput,
  opts: RenderProjectCalendarIcsOptions,
): string {
  const brand = opts.brand?.trim() || 'Ludy';
  const locale = opts.locale ?? 'vi';
  const uidPrefix = opts.uidPrefix ?? 'feed';
  const stamp = formatProjectIcsUtcTime(opts.now);
  const safeBase = sanitizeSafeHttpBase(opts.publicUrl);
  const slugSegment = input.slug ? `/${input.slug}` : '';
  const eventUrl = safeBase
    ? input.privacyMasked
      ? `${safeBase}${slugSegment}/projects`
      : `${safeBase}${slugSegment}/projects/${sanitizeUidPart(input.projectId)}`
    : null;

  const defaultCalName = locale === 'en' ? 'Project calendar' : 'Lịch dự án';
  const calName = input.privacyMasked
    ? `${defaultCalName} - ${brand}`
    : `${oneLine(input.projectName ?? '') || defaultCalName} - ${brand}`;

  const maskedMilestoneSummary = locale === 'en' ? 'Ludy: Project milestone' : 'Ludy: Cột mốc dự án';
  const maskedTaskSummary = locale === 'en' ? 'Ludy: Project task due' : 'Ludy: Hạn dự án';

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Ludy//Projects//VI',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeProjectIcsText(calName)}`,
    ...(uidPrefix === 'feed'
      ? ['REFRESH-INTERVAL;VALUE=DURATION:PT15M', 'X-PUBLISHED-TTL:PT15M']
      : []),
  ];

  if (input.includeMilestones) {
    const sortedMilestones = [...input.milestones].sort(
      (a, b) => a.targetOn.localeCompare(b.targetOn) || a.id.localeCompare(b.id),
    );
    for (const milestone of sortedMilestones) {
      if (!DAY_RE.test(milestone.targetOn)) continue;
      if (milestone.status === 'archived') continue;
      const startDate = milestone.targetOn.replaceAll('-', '');
      const endDate = addTodoLocalDays(milestone.targetOn, 1).replaceAll('-', '');
      const summary = input.privacyMasked
        ? maskedMilestoneSummary
        : oneLine(milestone.name ?? '') || maskedMilestoneSummary;
      const escapedSummary = escapeProjectIcsText(summary);
      const descriptionLine =
        !input.privacyMasked && eventUrl
          ? [
              `DESCRIPTION:${escapeProjectIcsText(
                locale === 'en'
                  ? `Project milestone\nOpen in ${brand}: ${eventUrl}`
                  : `Cột mốc dự án\nMở trong ${brand}: ${eventUrl}`,
              )}`,
            ]
          : [];
      lines.push(
        'BEGIN:VEVENT',
        `UID:${uidPrefix}-proj-milestone-${sanitizeUidPart(milestone.id)}@ludy`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${startDate}`,
        `DTEND;VALUE=DATE:${endDate}`,
        `SUMMARY:${escapedSummary}`,
        ...descriptionLine,
        'STATUS:CONFIRMED',
        ...(eventUrl ? [`URL:${eventUrl}`] : []),
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT10M',
        `DESCRIPTION:${escapedSummary}`,
        'END:VALARM',
        'END:VEVENT',
      );
    }
  }

  if (input.includeTasks) {
    const sortedTasks = [...input.tasks].sort(
      (a, b) => a.due.localeCompare(b.due) || a.id.localeCompare(b.id),
    );
    for (const task of sortedTasks) {
      if (task.status === 'cancelled') continue;
      const start = new Date(task.due);
      if (Number.isNaN(start.getTime())) continue;
      const end = new Date(start.getTime() + TASK_EVENT_DURATION_MINUTES * 60_000);
      const summary = input.privacyMasked
        ? maskedTaskSummary
        : oneLine(task.title ?? '') || maskedTaskSummary;
      const escapedSummary = escapeProjectIcsText(summary);
      const descriptionLine =
        !input.privacyMasked && eventUrl
          ? [
              `DESCRIPTION:${escapeProjectIcsText(
                locale === 'en'
                  ? `Project task due\nOpen in ${brand}: ${eventUrl}`
                  : `Hạn công việc dự án\nMở trong ${brand}: ${eventUrl}`,
              )}`,
            ]
          : [];
      lines.push(
        'BEGIN:VEVENT',
        `UID:${uidPrefix}-proj-task-${sanitizeUidPart(task.id)}@ludy`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${formatProjectIcsUtcTime(start)}`,
        `DTEND:${formatProjectIcsUtcTime(end)}`,
        `SUMMARY:${escapedSummary}`,
        ...descriptionLine,
        'STATUS:CONFIRMED',
        ...(eventUrl ? [`URL:${eventUrl}`] : []),
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT10M',
        `DESCRIPTION:${escapedSummary}`,
        'END:VALARM',
        'END:VEVENT',
      );
    }
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldProjectIcsLine).join('\r\n')}\r\n`;
}
