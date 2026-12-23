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
  { key: 'projects.marginThin', params: { count: 2 } },
  { key: 'projects.okrSlippingProjects', params: { count: 2 } },
  { key: 'projects.milestonePendingAcceptance', params: { count: 2 } },
  { key: 'projects.milestoneBillingOverdue', params: { count: 3 } },
  { key: 'projects.retainerHoursCapOver', params: { count: 2 } },
  { key: 'projects.retainerHoursCapWarning', params: { count: 3 } },
  { key: 'projects.retainerRenewalDue', params: { count: 2 } },
  { key: 'projects.expensesMissingVoucher', params: { count: 2 } },
  { key: 'projects.expensesUnbilledPassthrough', params: { count: 3 } },
  { key: 'projects.portalDocRequestsOverdue', params: { count: 2 } },
  { key: 'projects.timesheetUnsubmittedDrafts', params: { count: 2 } },
  { key: 'projects.timesheetPendingApproval', params: { count: 3 } },
  { key: 'projects.timeUnbilledStale', params: { count: 4 } },
  { key: 'projects.changeOrdersPendingClient', params: { count: 2 } },
  { key: 'projects.esignUnsignedOverdue', params: { count: 2 } },
  { key: 'projects.portalCsatRecoveryNeeded', params: { count: 2 } },
  { key: 'projects.retentionReleaseDueSoon', params: { count: 2 } },
  { key: 'projects.warrantyExpiringSoon', params: { count: 2 } },
  { key: 'projects.warrantyDefectSlaBreach', params: { count: 2 } },
  { key: 'projects.triageReadyToNotify', params: { count: 2 } },
  { key: 'projects.more', params: { count: 5 } },
];

type Say = (key: string, values?: Record<string, string | number>) => string;
const sayIn = (lang: 'en' | 'vi'): Say => translatorFor(lang) as unknown as Say;

const source = readFileSync(fileURLToPath(new URL('../../../modules/projects/src/today.ts', import.meta.url)), 'utf8');
const sourceKeys = [...new Set([...source.matchAll(/key:\s*'(projects\.[A-Za-z]+)'/g)].map((m) => m[1] as string))];

describe('the Projects items of Home, in words (#2596)', () => {
  it('covers every title key emitted by modules/projects/src/today.ts in both catalogs', () => {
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
    expect(enSay('today.items.projects.expensesMissingVoucher', { count: 1 })).toBe(
      '1 project expense is over 7 days old without a Finance voucher proposal',
    );
    expect(enSay('today.items.projects.expensesMissingVoucher', { count: 2 })).toBe(
      '2 project expenses are over 7 days old without a Finance voucher proposal',
    );
    expect(viSay('today.items.projects.expensesMissingVoucher', { count: 2 })).toBe(
      '2 khoản chi phí dự án đã phát sinh quá 7 ngày chưa đề nghị hạch toán',
    );
    expect(enSay('today.items.projects.expensesUnbilledPassthrough', { count: 1 })).toBe(
      '1 billable pass-through project expense is over 7 days old and still unbilled',
    );
    expect(enSay('today.items.projects.expensesUnbilledPassthrough', { count: 3 })).toBe(
      '3 billable pass-through project expenses are over 7 days old and still unbilled',
    );
    expect(viSay('today.items.projects.expensesUnbilledPassthrough', { count: 3 })).toBe(
      '3 khoản chi hộ dự án đã phát sinh quá 7 ngày chưa lập hóa đơn thu lại khách',
    );
    expect(enSay('today.items.projects.portalDocRequestsOverdue', { count: 1 })).toBe(
      '1 client portal document request is overdue',
    );
    expect(enSay('today.items.projects.portalDocRequestsOverdue', { count: 2 })).toBe(
      '2 client portal document requests are overdue',
    );
    expect(viSay('today.items.projects.portalDocRequestsOverdue', { count: 2 })).toBe(
      '2 yêu cầu tài liệu trên cổng khách hàng đã quá hạn',
    );
    expect(enSay('today.items.projects.timesheetUnsubmittedDrafts', { count: 1 })).toBe(
      '1 draft time entry from prior weeks still needs submission',
    );
    expect(enSay('today.items.projects.timesheetUnsubmittedDrafts', { count: 2 })).toBe(
      '2 draft time entries from prior weeks still need submission',
    );
    expect(viSay('today.items.projects.timesheetUnsubmittedDrafts', { count: 2 })).toBe(
      '2 lượt ghi giờ nháp từ tuần trước của bạn chưa gửi duyệt',
    );
    expect(enSay('today.items.projects.timesheetPendingApproval', { count: 1 })).toBe(
      '1 submitted time entry has waited over 3 days for approval',
    );
    expect(enSay('today.items.projects.timesheetPendingApproval', { count: 3 })).toBe(
      '3 submitted time entries have waited over 3 days for approval',
    );
    expect(viSay('today.items.projects.timesheetPendingApproval', { count: 3 })).toBe(
      '3 lượt chấm công đã gửi đang chờ bạn duyệt quá 3 ngày',
    );
    expect(enSay('today.items.projects.timeUnbilledStale', { count: 1 })).toBe(
      '1 approved billable time entry is over 7 days old and still unbilled',
    );
    expect(enSay('today.items.projects.timeUnbilledStale', { count: 4 })).toBe(
      '4 approved billable time entries are over 7 days old and still unbilled',
    );
    expect(viSay('today.items.projects.timeUnbilledStale', { count: 4 })).toBe(
      '4 lượt giờ công tính phí đã duyệt quá 7 ngày chưa lập hóa đơn',
    );
    expect(enSay('today.items.projects.changeOrdersPendingClient', { count: 1 })).toBe(
      '1 change order has been awaiting client approval for over 3 days',
    );
    expect(enSay('today.items.projects.changeOrdersPendingClient', { count: 2 })).toBe(
      '2 change orders have been awaiting client approval for over 3 days',
    );
    expect(viSay('today.items.projects.changeOrdersPendingClient', { count: 2 })).toBe(
      '2 đề nghị phát sinh đã gửi khách hàng quá 3 ngày chưa phản hồi',
    );
    expect(enSay('today.items.projects.marginThin', { count: 1 })).toBe(
      '1 active project has a thin profit margin under 20%',
    );
    expect(enSay('today.items.projects.marginThin', { count: 3 })).toBe(
      '3 active projects have a thin profit margin under 20%',
    );
    expect(viSay('today.items.projects.marginThin', { count: 2 })).toBe(
      '2 dự án đang triển khai có biên lợi nhuận mỏng dưới 20% cần rà soát',
    );
    expect(enSay('today.items.projects.esignUnsignedOverdue', { count: 1 })).toBe(
      '1 project eSign envelope has been awaiting signature for over 3 days',
    );
    expect(enSay('today.items.projects.esignUnsignedOverdue', { count: 3 })).toBe(
      '3 project eSign envelopes have been awaiting signature for over 3 days',
    );
    expect(viSay('today.items.projects.esignUnsignedOverdue', { count: 3 })).toBe(
      '3 hồ sơ eSign dự án đã gửi quá 3 ngày chưa hoàn tất ký',
    );
    expect(enSay('today.items.projects.triageReadyToNotify', { count: 1 })).toBe(
      '1 client conversation request has finished work and can now be reported back to the client',
    );
    expect(enSay('today.items.projects.triageReadyToNotify', { count: 3 })).toBe(
      '3 client conversation requests have finished work and can now be reported back to the client',
    );
    expect(viSay('today.items.projects.triageReadyToNotify', { count: 3 })).toBe(
      '3 yêu cầu từ hội thoại khách hàng đã hoàn thành công việc, sẵn sàng báo khách',
    );
    expect(enSay('today.items.projects.portalCsatRecoveryNeeded', { count: 1 })).toBe(
      '1 client portal CSAT rating is at 3 stars or below and needs recovery follow-up',
    );
    expect(enSay('today.items.projects.portalCsatRecoveryNeeded', { count: 3 })).toBe(
      '3 client portal CSAT ratings are at 3 stars or below and need recovery follow-up',
    );
    expect(viSay('today.items.projects.portalCsatRecoveryNeeded', { count: 3 })).toBe(
      '3 đánh giá hài lòng trên cổng khách hàng từ 3 sao trở xuống đang chờ xử lý khắc phục',
    );
    expect(enSay('today.items.projects.retentionReleaseDueSoon', { count: 1 })).toBe(
      '1 project retention holdback is due for release within 14 days',
    );
    expect(enSay('today.items.projects.retentionReleaseDueSoon', { count: 2 })).toBe(
      '2 project retention holdbacks are due for release within 14 days',
    );
    expect(viSay('today.items.projects.retentionReleaseDueSoon', { count: 2 })).toBe(
      '2 khoản tiền giữ lại bảo hành dự án sắp đến hạn giải tỏa trong 14 ngày tới',
    );
    expect(enSay('today.items.projects.warrantyExpiringSoon', { count: 1 })).toBe(
      '1 project warranty expires within 30 days',
    );
    expect(enSay('today.items.projects.warrantyExpiringSoon', { count: 3 })).toBe(
      '3 project warranties expire within 30 days',
    );
    expect(viSay('today.items.projects.warrantyExpiringSoon', { count: 3 })).toBe(
      '3 thẻ bảo hành dự án sắp hết hạn trong 30 ngày tới',
    );
    expect(enSay('today.items.projects.warrantyDefectSlaBreach', { count: 1 })).toBe(
      '1 warranty defect ticket has breached its SLA response deadline',
    );
    expect(enSay('today.items.projects.warrantyDefectSlaBreach', { count: 2 })).toBe(
      '2 warranty defect tickets have breached its SLA response deadline',
    );
    expect(viSay('today.items.projects.warrantyDefectSlaBreach', { count: 2 })).toBe(
      '2 phiếu báo lỗi bảo hành đã quá hạn SLA xử lý',
    );
  });
});
