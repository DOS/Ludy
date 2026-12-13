// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for project starter templates, calendar/month-end recurrence math, and schemas (#2607).
import { describe, expect, it } from 'vitest';
import {
  BOARD_TASK_STATUSES,
  BUILTIN_PROJECT_TEMPLATE_KEYS,
  NOTE_TITLE_MAX,
  PROJECT_COLUMN_COLORS,
  PROJECT_COLUMN_NAME_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_TEMPLATE_CATEGORIES,
  PROJECT_TEMPLATE_TASKS_MAX,
  zProjectCreateFromTemplateInput,
  zProjectTaskRecurrence,
  zProjectTemplateCreateInput,
} from '@ludy/kernel-contract';
import {
  addLocalDays,
  daysBetweenLocalDates,
  daysInMonth,
  nextProjectRecurrenceDate,
  starterPlaybookSopNotes,
  starterProjectTemplates,
} from '../src/index.ts';

describe('project templates & recurring task rules (#2607, #4908, #8533)', () => {
  it('ships 8 localized SME playbook templates in exact order with categories, milestones, and starter SOP notes', () => {
    expect([...BUILTIN_PROJECT_TEMPLATE_KEYS]).toEqual([
      'software-project',
      'marketing-project',
      'monthly-close',
      'client-onboarding',
      'campaign-launch',
      'employee-onboarding',
      'client-contract-delivery',
      'branch-opening',
    ]);

    for (const language of ['vi', 'en'] as const) {
      const starters = starterProjectTemplates(language);
      expect(starters.map((s) => s.builtinKey)).toEqual([...BUILTIN_PROJECT_TEMPLATE_KEYS]);
      expect(starters).toHaveLength(8);

      for (const tpl of starters) {
        expect(tpl.source).toBe('builtin');
        expect(PROJECT_TEMPLATE_CATEGORIES).toContain(tpl.category);
        expect(tpl.name.trim().length).toBeGreaterThan(0);
        expect(tpl.name).not.toMatch(/[\u2013\u2014]/);
        expect(tpl.description?.trim().length).toBeGreaterThan(0);
        expect(tpl.description).not.toMatch(/[\u2013\u2014]/);
        expect(tpl.tasks.length).toBeGreaterThan(0);
        expect(tpl.tasks.length).toBeLessThanOrEqual(PROJECT_TEMPLATE_TASKS_MAX);
        for (const item of tpl.tasks) {
          expect(item.title.trim().length).toBeGreaterThan(0);
          expect(item.title).not.toMatch(/[\u2013\u2014]/);
          if (item.description) {
            expect(item.description).not.toMatch(/[\u2013\u2014]/);
          }
          if (item.dueOffsetDays !== undefined && item.dueOffsetDays !== null) {
            expect(item.dueOffsetDays).toBeGreaterThanOrEqual(0);
            expect(item.dueOffsetDays).toBeLessThanOrEqual(365);
          }
        }

        // Every built-in playbook ships 2-3 starter milestones with unique names and valid due offsets.
        expect(tpl.defaultMilestones).toBeDefined();
        expect(tpl.defaultMilestones!.length).toBeGreaterThanOrEqual(2);
        expect(tpl.defaultMilestones!.length).toBeLessThanOrEqual(3);
        expect(tpl.milestoneCount).toBe(tpl.defaultMilestones!.length);
        const msLower = new Set<string>();
        for (const ms of tpl.defaultMilestones!) {
          expect(ms.name.trim().length).toBeGreaterThan(0);
          expect(ms.name.length).toBeLessThanOrEqual(PROJECT_MILESTONE_NAME_MAX);
          expect(ms.name).not.toMatch(/[\u2013\u2014]/);
          expect(ms.dueOffsetDays).toBeGreaterThanOrEqual(0);
          expect(ms.dueOffsetDays).toBeLessThanOrEqual(365);
          expect(msLower.has(ms.name.toLowerCase())).toBe(false);
          msLower.add(ms.name.toLowerCase());
        }

        // Every built-in playbook ships 1-2 structured starter SOP notes with practical Vietnamese/English SME sections.
        expect(tpl.starterSopPreviews).toBeDefined();
        expect(tpl.starterSopPreviews!.length).toBeGreaterThanOrEqual(1);
        expect(tpl.starterSopPreviews!.length).toBeLessThanOrEqual(2);
        expect(tpl.starterSopCount).toBe(tpl.starterSopPreviews!.length);
        const sops = starterPlaybookSopNotes(tpl.builtinKey!, language);
        expect(sops).toHaveLength(tpl.starterSopPreviews!.length);
        for (const sop of sops) {
          expect(sop.title.trim().length).toBeGreaterThan(0);
          expect(sop.title.length).toBeLessThanOrEqual(NOTE_TITLE_MAX);
          expect(sop.title).not.toMatch(/[\u2013\u2014]/);
          expect(sop.summary).not.toMatch(/[\u2013\u2014]/);
          expect(sop.body).not.toMatch(/[\u2013\u2014]/);
          expect(sop.body).toContain(language === 'vi' ? '## Mục tiêu' : '## Objective');
          expect(sop.body).toContain(language === 'vi' ? '## Phạm vi' : '## Scope');
          expect(sop.body).toContain(language === 'vi' ? '## Các bước thực hiện' : '## Execution steps');
          expect(sop.body).toContain(language === 'vi' ? '## Kiểm soát rủi ro' : '## Risk controls');
          expect(sop.body).toContain(language === 'vi' ? '## Đầu mối phụ trách' : '## Owners and contacts');
        }
      }

      const software = starters[0]!;
      expect(software.builtinKey).toBe('software-project');
      expect(software.category).toBe('software');
      expect(software.name).toBe(language === 'vi' ? 'Dự án phần mềm' : 'Software project');
      expect(software.tasks.map((t) => t.dueOffsetDays)).toEqual([1, 3, 7, 9, 10]);
      expect(software.defaultColumns).toBeDefined();
      expect(software.defaultColumns?.map((c) => c.taskStatus)).toEqual([...BOARD_TASK_STATUSES]);
      for (const col of software.defaultColumns ?? []) {
        expect(col.name.trim().length).toBeGreaterThan(0);
        expect(col.name.length).toBeLessThanOrEqual(PROJECT_COLUMN_NAME_MAX);
        expect(col.name).not.toMatch(/[\u2013\u2014]/);
        expect(PROJECT_COLUMN_COLORS).toContain(col.color);
      }

      const marketing = starters[1]!;
      expect(marketing.builtinKey).toBe('marketing-project');
      expect(marketing.category).toBe('marketing_growth');
      expect(marketing.name).toBe(language === 'vi' ? 'Dự án Marketing' : 'Marketing project');
      expect(marketing.tasks.map((t) => t.dueOffsetDays)).toEqual([1, 4, 6, 10, 14]);
      expect(marketing.defaultColumns).toBeUndefined();

      const empOnboarding = starters.find((s) => s.builtinKey === 'employee-onboarding');
      expect(empOnboarding?.category).toBe('operations_hr');
      expect(empOnboarding?.starterSopCount).toBe(2);

      const contractDelivery = starters.find((s) => s.builtinKey === 'client-contract-delivery');
      expect(contractDelivery?.category).toBe('client_delivery');

      const branchOpening = starters.find((s) => s.builtinKey === 'branch-opening');
      expect(branchOpening?.category).toBe('operations_hr');
    }
  });

  it('computes weekly recurrence across week boundaries and intervals', () => {
    // 2026-11-17 is Tuesday (weekday = 2).
    const sameWeekFriday = { cadence: 'weekly' as const, interval: 2, weekday: 5, timeZone: 'Asia/Ho_Chi_Minh' };
    expect(nextProjectRecurrenceDate(sameWeekFriday, '2026-11-17')).toBe('2026-11-20');
    expect(nextProjectRecurrenceDate(sameWeekFriday, '2026-11-20')).toBe('2026-12-04');

    const everyTwoTuesdays = { cadence: 'weekly' as const, interval: 2, weekday: 2, timeZone: 'Asia/Ho_Chi_Minh' };
    expect(nextProjectRecurrenceDate(everyTwoTuesdays, '2026-11-17')).toBe('2026-12-01');
    expect(nextProjectRecurrenceDate(everyTwoTuesdays, '2026-12-01')).toBe('2026-12-15');

    const sundayRule = { cadence: 'weekly' as const, interval: 1, weekday: 0, timeZone: 'Asia/Ho_Chi_Minh' };
    expect(nextProjectRecurrenceDate(sundayRule, '2026-11-17')).toBe('2026-11-22');
  });

  it('computes monthly recurrence for fixed days and month-end -1 including leap years', () => {
    const fixedDay = { cadence: 'monthly' as const, interval: 1, monthDay: 15, timeZone: 'Asia/Ho_Chi_Minh' };
    expect(nextProjectRecurrenceDate(fixedDay, '2026-11-10')).toBe('2026-11-15');
    expect(nextProjectRecurrenceDate(fixedDay, '2026-11-15')).toBe('2026-12-15');
    expect(nextProjectRecurrenceDate(fixedDay, '2026-12-15')).toBe('2027-01-15');

    const quarterlyDay = { cadence: 'monthly' as const, interval: 3, monthDay: 5, timeZone: 'Asia/Ho_Chi_Minh' };
    expect(nextProjectRecurrenceDate(quarterlyDay, '2026-11-05')).toBe('2027-02-05');

    const monthEnd = { cadence: 'monthly' as const, interval: 1, monthDay: -1, timeZone: 'Asia/Ho_Chi_Minh' };
    expect(nextProjectRecurrenceDate(monthEnd, '2026-11-15')).toBe('2026-11-30');
    expect(nextProjectRecurrenceDate(monthEnd, '2026-11-30')).toBe('2026-12-31');
    expect(nextProjectRecurrenceDate(monthEnd, '2026-12-31')).toBe('2027-01-31');
    expect(nextProjectRecurrenceDate(monthEnd, '2027-01-31')).toBe('2027-02-28');
    expect(nextProjectRecurrenceDate(monthEnd, '2027-02-28')).toBe('2027-03-31');
    // 2028 is a leap year.
    expect(nextProjectRecurrenceDate(monthEnd, '2028-01-31')).toBe('2028-02-29');
    expect(daysInMonth(2028, 2)).toBe(29);
  });

  it('respects until date boundary strictly', () => {
    const rule = {
      cadence: 'weekly' as const,
      interval: 1,
      weekday: 2,
      timeZone: 'Asia/Ho_Chi_Minh',
      until: '2026-11-24',
    };
    expect(nextProjectRecurrenceDate(rule, '2026-11-17')).toBe('2026-11-24');
    expect(nextProjectRecurrenceDate(rule, '2026-11-24')).toBeNull();
  });

  it('handles calendar day arithmetic cleanly', () => {
    expect(addLocalDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(daysBetweenLocalDates('2027-01-02', '2026-12-30')).toBe(3);
  });

  it('validates recurrence & template schemas cleanly', () => {
    expect(zProjectTaskRecurrence.safeParse({ cadence: 'weekly', interval: 1, weekday: 1, timeZone: 'Asia/Ho_Chi_Minh' }).success).toBe(true);
    expect(zProjectTaskRecurrence.safeParse({ cadence: 'monthly', interval: 1, monthDay: -1, timeZone: 'Asia/Ho_Chi_Minh' }).success).toBe(true);
    expect(zProjectTaskRecurrence.safeParse({ cadence: 'weekly', interval: 1, monthDay: 1, timeZone: 'Asia/Ho_Chi_Minh' }).success).toBe(false);
    expect(zProjectTaskRecurrence.safeParse({ cadence: 'monthly', interval: 1, monthDay: 30, timeZone: 'Asia/Ho_Chi_Minh' }).success).toBe(false);

    expect(zProjectTemplateCreateInput.safeParse({ name: 'T', tasks: [{ title: 'A', dueOffsetDays: 0 }] }).success).toBe(true);
    expect(
      zProjectTemplateCreateInput.safeParse({
        name: 'T',
        tasks: [{ title: 'A', tainted: true } as unknown as { title: string }],
      }).success,
    ).toBe(false);
    expect(zProjectTemplateCreateInput.safeParse({ name: 'T' }).success).toBe(false);
    expect(
      zProjectTemplateCreateInput.safeParse({
        name: 'T',
        sourceProjectId: '10000000-0000-4000-8000-000000000001',
        tasks: [],
      }).success,
    ).toBe(false);

    for (const key of BUILTIN_PROJECT_TEMPLATE_KEYS) {
      expect(zProjectCreateFromTemplateInput.safeParse({ builtinKey: key }).success, key).toBe(true);
      expect(zProjectCreateFromTemplateInput.safeParse({ builtinKey: key, includeStarterSops: false }).success, key).toBe(true);
    }
    expect(zProjectCreateFromTemplateInput.safeParse({}).success).toBe(false);
  });
});
