// SPDX-License-Identifier: AGPL-3.0-only
// The shape of one year's days-off file (issue #2143). A day is a day off for a tax deadline only when a document we can cite says so
// (the fixed statutory holidays of Labor Code 45/2019/QH14 Article 112(1) aside, which deadline-day.ts knows): the year's file lists those days,
// each with its source, and a year with no file has none. The file is pure data, one per year, made each October from the Ministry of Home
// Affairs' notice (it arrives about four months before Tết); the tests below (days-off.test.ts) hold every file to this schema.
import { z } from 'zod';

// statutory: a holiday of Article 112(1) on the date a notice gives (Tết, the National Day neighbour, the Hùng Kings day).
// compensatory: the working day that makes up a holiday on a weekly rest day (Article 111(3)), or the days a notice adds to the Tết block.
// swapped: a working day exchanged for a Saturday worked (see workDays).
// extra: a one-off day off a notice or the Government adds for the year.
export const DAY_OFF_KINDS = ['statutory', 'compensatory', 'swapped', 'extra'] as const;
export type DayOffKind = (typeof DAY_OFF_KINDS)[number];

// announced: a notice exists and the project has put its days here. confirmed: the partner's accountant (#61) checked the year's file.
export const DAYS_OFF_STATUSES = ['announced', 'confirmed'] as const;

// signed: the project read the signed text of the document. reported: only a copy or a news report of it was read (the note says which).
export const DAYS_OFF_EVIDENCE = ['signed', 'reported'] as const;

export const zDaysOffSource = z.strictObject({
  // A short key the year's days name: the document's number ("10065/VPCP-KGVX") or the article for a statute.
  id: z.string().trim().min(1).max(80),
  issuer: z.string().trim().min(1).max(120),
  // The date of the document.
  date: z.iso.date(),
  evidence: z.enum(DAYS_OFF_EVIDENCE),
  note: z.string().trim().max(400).optional(),
});
export type DaysOffSource = z.infer<typeof zDaysOffSource>;

export const zDayOff = z.strictObject({
  date: z.iso.date(),
  kind: z.enum(DAY_OFF_KINDS),
  name: z.string().trim().min(1).max(80),
  // The id of one of the year's sources.
  source: z.string().trim().min(1).max(80),
  note: z.string().trim().max(400).optional(),
});
export type DayOff = z.infer<typeof zDayOff>;

// A Saturday or Sunday that is a working day for the tax authority, worked in exchange for the day off named by `swappedFor`. A deadline on it
// is not moved (the safe side: the date shown is never later than the real one).
export const zWorkDay = z.strictObject({ date: z.iso.date(), swappedFor: z.iso.date(), source: z.string().trim().min(1).max(80) });
export type WorkDay = z.infer<typeof zWorkDay>;

const weekdayOf = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay();

export const zDaysOffYear = z
  .strictObject({
    year: z.number().int().min(2020).max(2100),
    status: z.enum(DAYS_OFF_STATUSES),
    sources: z.array(zDaysOffSource).min(1).max(20),
    days: z.array(zDayOff).max(60),
    workDays: z.array(zWorkDay).max(10),
  })
  .superRefine((value, ctx) => {
    const prefix = `${value.year}-`;
    const sourceIds = new Set<string>();
    value.sources.forEach((source, i) => {
      if (sourceIds.has(source.id)) ctx.addIssue({ code: 'custom', path: ['sources', i, 'id'], message: 'duplicate source id' });
      sourceIds.add(source.id);
    });
    const seen = new Set<string>();
    const swappedOff = new Set<string>();
    value.days.forEach((day, i) => {
      if (!day.date.startsWith(prefix)) ctx.addIssue({ code: 'custom', path: ['days', i, 'date'], message: 'the day is outside the year' });
      if (seen.has(day.date)) ctx.addIssue({ code: 'custom', path: ['days', i, 'date'], message: 'duplicate day' });
      seen.add(day.date);
      if (!sourceIds.has(day.source)) ctx.addIssue({ code: 'custom', path: ['days', i, 'source'], message: 'unknown source' });
      if (day.kind === 'swapped') swappedOff.add(day.date);
    });
    const worked = new Set<string>();
    value.workDays.forEach((work, i) => {
      if (!work.date.startsWith(prefix)) ctx.addIssue({ code: 'custom', path: ['workDays', i, 'date'], message: 'the day is outside the year' });
      const weekday = weekdayOf(work.date);
      if (weekday !== 0 && weekday !== 6) ctx.addIssue({ code: 'custom', path: ['workDays', i, 'date'], message: 'a worked day must be a Saturday or a Sunday' });
      if (worked.has(work.date)) ctx.addIssue({ code: 'custom', path: ['workDays', i, 'date'], message: 'duplicate worked day' });
      worked.add(work.date);
      if (seen.has(work.date)) ctx.addIssue({ code: 'custom', path: ['workDays', i, 'date'], message: 'a day cannot be both off and worked' });
      if (!swappedOff.has(work.swappedFor)) ctx.addIssue({ code: 'custom', path: ['workDays', i, 'swappedFor'], message: 'the swapped day is not listed as a swapped day off' });
      if (!sourceIds.has(work.source)) ctx.addIssue({ code: 'custom', path: ['workDays', i, 'source'], message: 'unknown source' });
    });
  });
export type DaysOffYear = z.infer<typeof zDaysOffYear>;
