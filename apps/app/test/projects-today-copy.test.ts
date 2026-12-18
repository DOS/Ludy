// SPDX-License-Identifier: AGPL-3.0-only
// The words of the Projects items of Home (#2596): every title key `projects.today` returns (modules/projects/src/today.ts)
// has its text in both languages, built from the numeric params the read sends, and never duplicates Vy's name or uses forbidden copy.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { translatorFor } from '../src/i18n/runtime.ts';

const TITLES: Array<{ key: string; params: Record<string, string | number> }> = [
  { key: 'projects.taskOverdue', params: {} },
  { key: 'projects.taskOverdueDays', params: { days: 2 } },
  { key: 'projects.taskDueToday', params: {} },
  { key: 'projects.ownerTaskOverdue', params: {} },
  { key: 'projects.ownerTaskOverdueDays', params: { days: 4 } },
  { key: 'projects.vacantSeat', params: {} },
  { key: 'projects.waitingStuck', params: { days: 3 } },
  { key: 'projects.blockingTasks', params: { count: 2 } },
  { key: 'projects.budgetWarning', params: { pct: 85 } },
  { key: 'projects.budgetExceeded', params: { pct: 112 } },
  { key: 'projects.costBudgetWarning', params: { pct: 85 } },
  { key: 'projects.costBudgetExceeded', params: { pct: 100 } },
  { key: 'projects.marginNegative', params: { pct: 120 } },
  { key: 'projects.okrSlippingProjects', params: { count: 2 } },
  { key: 'projects.milestonePendingAcceptance', params: { count: 2 } },
  { key: 'projects.milestoneBillingOverdue', params: { count: 3 } },
  { key: 'projects.workloadOverloadedMembers', params: { count: 2 } },
  { key: 'projects.workloadSelfOverloaded', params: { pct: 125 } },
  { key: 'projects.workloadLeaveConflicts', params: { count: 3 } },
  { key: 'projects.more', params: { count: 5 } },
];

type Say = (key: string, values?: Record<string, string | number>) => string;
const sayIn = (lang: 'en' | 'vi'): Say => translatorFor(lang) as unknown as Say;

const source = readFileSync(fileURLToPath(new URL('../../../modules/projects/src/today.ts', import.meta.url)), 'utf8');
const sourceKeys = [...new Set([...source.matchAll(/key:\s*'(projects\.[A-Za-z]+)'/g)].map((m) => m[1] as string))];
const mobileViewStateSource = readFileSync(
  fileURLToPath(new URL('../../../apps/mobile/src/screens/approvals/view-state.ts', import.meta.url)),
  'utf8',
);
const mobileProjectKeys = [
  ...new Set([...mobileViewStateSource.matchAll(/'(projects\.[A-Za-z]+)'\s*:/g)].map((m) => m[1] as string)),
];

describe('the Projects items of Home, in words (#2596)', () => {
  it('covers every title key emitted by modules/projects/src/today.ts in web and mobile catalogs', () => {
    expect(sourceKeys.sort()).toEqual(TITLES.map((t) => t.key).sort());
    for (const [locale, catalog] of [
      ['en', en],
      ['vi', vi],
    ] as const) {
      const projects = (catalog as unknown as { today: { items: { projects: Record<string, unknown> } } }).today.items.projects;
      for (const fullKey of sourceKeys) {
        const subKey = fullKey.replace(/^projects\./, '');
        expect(typeof projects[subKey], `${locale} ${fullKey}`).toBe('string');
      }
    }
    for (const fullKey of sourceKeys) {
      expect(mobileProjectKeys, `mobile view-state.ts missing ${fullKey}`).toContain(fullKey);
    }
  });

  it('has text in both languages with every param rendered and no coworker or forbidden terms', () => {
    for (const lang of ['en', 'vi'] as const) {
      const say = sayIn(lang);
      for (const title of TITLES) {
        const text = say(`today.items.${title.key}`, title.params);
        expect(text, `${lang} ${title.key}`).not.toContain('today.items');
        expect(text.length, `${lang} ${title.key}`).toBeGreaterThan(10);
        // TodayRow already prints "Từ Vy" / "From Vy" from todayCoworkerKey('projects') === 'gm'.
        expect(text, `${lang} ${title.key}`).not.toMatch(/\b(Vy|Ly|Dy|Uy)\b/);
        expect(text, `${lang} ${title.key}`).not.toMatch(/assistant|trợ lý/i);
        for (const [name, value] of Object.entries(title.params)) {
          expect(text, `${lang} ${title.key} ${name}`).toContain(String(value));
        }
      }
    }
  });

  it('renders singular and plural day and count forms cleanly', () => {
    const enSay = sayIn('en');
    const viSay = sayIn('vi');
    expect(enSay('today.items.projects.taskOverdueDays', { days: 1 })).toBe(
      'A project task for you is 1 day overdue',
    );
    expect(enSay('today.items.projects.taskOverdueDays', { days: 5 })).toBe(
      'A project task for you is 5 days overdue',
    );
    expect(viSay('today.items.projects.taskOverdueDays', { days: 5 })).toBe(
      'Một việc dự án của bạn đã quá hạn 5 ngày',
    );
    expect(enSay('today.items.projects.waitingStuck', { days: 3 })).toBe(
      'A task in a project you own has been waiting without an update for 3 days',
    );
    expect(viSay('today.items.projects.waitingStuck', { days: 3 })).toBe(
      'Một việc trong dự án bạn phụ trách đang chờ 3 ngày chưa có cập nhật',
    );
    expect(enSay('today.items.projects.more', { count: 1 })).toBe('1 more project task needs your attention');
    expect(enSay('today.items.projects.more', { count: 4 })).toBe('4 more project tasks need your attention');
    expect(enSay('today.items.projects.okrSlippingProjects', { count: 1 })).toBe(
      '1 project linked to a company OKR is slipping',
    );
    expect(enSay('today.items.projects.okrSlippingProjects', { count: 3 })).toBe(
      '3 projects linked to a company OKR are slipping',
    );
    expect(viSay('today.items.projects.okrSlippingProjects', { count: 2 })).toBe(
      '2 dự án liên kết mục tiêu công ty đang chậm tiến độ cần rà soát',
    );
    expect(enSay('today.items.projects.milestonePendingAcceptance', { count: 1 })).toBe(
      '1 completed milestone needs client acceptance before billing',
    );
    expect(enSay('today.items.projects.milestonePendingAcceptance', { count: 2 })).toBe(
      '2 completed milestones need client acceptance before billing',
    );
    expect(viSay('today.items.projects.milestonePendingAcceptance', { count: 2 })).toBe(
      '2 cột mốc đã hoàn thành cần nghiệm thu để thu tiền',
    );
    expect(enSay('today.items.projects.milestoneBillingOverdue', { count: 1 })).toBe(
      '1 billable milestone is overdue for invoicing or collection',
    );
    expect(enSay('today.items.projects.milestoneBillingOverdue', { count: 3 })).toBe(
      '3 billable milestones are overdue for invoicing or collection',
    );
    expect(viSay('today.items.projects.milestoneBillingOverdue', { count: 3 })).toBe(
      '3 cột mốc thanh toán đã quá hạn xuất hóa đơn hoặc thu tiền',
    );
    expect(enSay('today.items.projects.workloadOverloadedMembers', { count: 1 })).toBe(
      '1 team member is overloaded this week',
    );
    expect(enSay('today.items.projects.workloadOverloadedMembers', { count: 3 })).toBe(
      '3 team members are overloaded this week',
    );
    expect(viSay('today.items.projects.workloadOverloadedMembers', { count: 2 })).toBe(
      '2 thành viên đang quá tải khối lượng công việc trong tuần này',
    );
    expect(enSay('today.items.projects.workloadSelfOverloaded', { pct: 125 })).toBe(
      'Your workload this week is at 125% of capacity',
    );
    expect(viSay('today.items.projects.workloadSelfOverloaded', { pct: 125 })).toBe(
      'Khối lượng công việc tuần này của bạn đang ở mức 125% định mức',
    );
    expect(enSay('today.items.projects.workloadLeaveConflicts', { count: 1 })).toBe(
      '1 task has a due date colliding with approved leave in the next 14 days',
    );
    expect(enSay('today.items.projects.workloadLeaveConflicts', { count: 3 })).toBe(
      '3 tasks have a due date colliding with approved leave in the next 14 days',
    );
    expect(viSay('today.items.projects.workloadLeaveConflicts', { count: 3 })).toBe(
      '3 công việc có hạn hoàn thành trùng ngày nghỉ phép trong 14 ngày tới',
    );
  });
});
