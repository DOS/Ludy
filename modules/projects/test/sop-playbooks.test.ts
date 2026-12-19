// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 1 (#10092): Unit tests for Vietnam working-day relative deadline math,
// deterministic zero-AI SOP Markdown step parser, and SOP playbook contract validation.
import { describe, expect, it } from 'vitest';
import {
  SOP_PLAYBOOK_CADENCES,
  SOP_PLAYBOOK_STEPS_MAX,
  zSopPlaybookCreateInput,
  zSopPlaybookRunNowInput,
  zSopPlaybookScheduleConfig,
  zSopPlaybookStep,
  zSopPlaybookUpdateInput,
} from '@ludy/kernel-contract';
import {
  SOP_STEP_CHECKLIST_ITEMS_MAX,
  SOP_STEP_TITLE_MAX,
  addVietnamWorkingDays,
  inferRelativeWorkingDays,
  isVietnamPublicHoliday,
  isVietnamWorkingDay,
  parseSopMarkdownSteps,
  vietnamPublicHolidays,
} from '@ludy/l10n-vn';

describe('Vietnam working-day calendar & relative deadline calculator (#10092)', () => {
  it('returns statutory fixed + lunar holidays sorted chronologically', () => {
    const holidays2026 = vietnamPublicHolidays(2026);
    const dates = holidays2026.map((h) => h.date);
    expect(dates).toEqual([
      '2026-01-01',
      '2026-02-16',
      '2026-02-17',
      '2026-02-18',
      '2026-02-19',
      '2026-02-20',
      '2026-04-26',
      '2026-04-30',
      '2026-05-01',
      '2026-09-02',
    ]);
    expect(isVietnamPublicHoliday('2026-01-01')).toBe(true);
    expect(isVietnamPublicHoliday('2026-02-18')).toBe(true);
    expect(isVietnamPublicHoliday('2026-04-26')).toBe(true);
    expect(isVietnamPublicHoliday('2026-04-30')).toBe(true);
    expect(isVietnamPublicHoliday('2026-05-01')).toBe(true);
    expect(isVietnamPublicHoliday('2026-09-02')).toBe(true);
    expect(isVietnamPublicHoliday('2026-05-04')).toBe(false);
  });

  it('skips weekends and statutory VN public holidays on positive, zero, and negative offsets', () => {
    // Weekend skipping: 2026-04-10 is Friday, 2026-04-11 Sat, 2026-04-12 Sun, 2026-04-13 Mon
    expect(isVietnamWorkingDay('2026-04-10')).toBe(true);
    expect(isVietnamWorkingDay('2026-04-11')).toBe(false);
    expect(isVietnamWorkingDay('2026-04-12')).toBe(false);
    expect(addVietnamWorkingDays('2026-04-10', 1)).toBe('2026-04-13');
    expect(addVietnamWorkingDays('2026-04-13', -1)).toBe('2026-04-10');
    expect(addVietnamWorkingDays('2026-04-11', 0)).toBe('2026-04-13');
    expect(addVietnamWorkingDays('2026-04-10', 0)).toBe('2026-04-10');

    // Reunification Day (2026-04-30 Thu) + Labor Day (2026-05-01 Fri) + weekend -> Mon 2026-05-04
    expect(addVietnamWorkingDays('2026-04-29', 1)).toBe('2026-05-04');
    expect(addVietnamWorkingDays('2026-05-04', -1)).toBe('2026-04-29');
    expect(addVietnamWorkingDays('2026-04-30', 0)).toBe('2026-05-04');

    // Tet 2026 (Mon 2026-02-16 .. Fri 2026-02-20): Fri 2026-02-13 + 1 working day -> Mon 2026-02-23
    expect(addVietnamWorkingDays('2026-02-13', 1)).toBe('2026-02-23');
    expect(addVietnamWorkingDays('2026-02-23', -1)).toBe('2026-02-13');

    // Tet 2027 (Fri 2027-02-05 .. Tue 2027-02-09): Thu 2027-02-04 + 1 working day -> Wed 2027-02-10
    expect(addVietnamWorkingDays('2027-02-04', 1)).toBe('2027-02-10');

    // National Day (2026-09-02 Wed)
    expect(addVietnamWorkingDays('2026-09-01', 1)).toBe('2026-09-03');

    // Optional org/observed holiday dates (e.g. observed Hung Kings Mon 2026-04-27)
    const extra = new Set(['2026-04-27']);
    expect(isVietnamPublicHoliday('2026-04-27', extra)).toBe(true);
    expect(isVietnamWorkingDay('2026-04-27', extra)).toBe(false);
    // Mon 2026-05-04 minus 3 working days skipping 05-01, 04-30, 04-27 -> Wed 04-29 (-1), Tue 04-28 (-2), Fri 04-24 (-3)
    expect(addVietnamWorkingDays('2026-05-04', -3, extra)).toBe('2026-04-24');
  });

  it('rejects invalid dates and out-of-range or non-integer working day offsets', () => {
    expect(() => addVietnamWorkingDays('2026-02-30', 1)).toThrow();
    expect(() => addVietnamWorkingDays('not-a-date', 1)).toThrow();
    expect(() => addVietnamWorkingDays('2026-04-10', 1.5)).toThrow();
    expect(() => addVietnamWorkingDays('2026-04-10', 366)).toThrow();
    expect(() => addVietnamWorkingDays('2026-04-10', -366)).toThrow();
  });
});

describe('Deterministic SOP Markdown step parser (#10092)', () => {
  it('parses Markdown checklists with nested sub-bullets, sections, and timing hints', () => {
    const md = [
      '# SOP: Onboarding nhân sự mới',
      '',
      '## Mục tiêu',
      '- Giúp nhân sự mới làm việc trơn tru.',
      '',
      '## Trước ngày nhận việc',
      '- [ ] Chuẩn bị hợp đồng & máy tính (D-3)',
      '  - Ký thư mời nhận việc',
      '  - Cấp email công ty và tài khoản Ludy',
      '  Lưu ý kiểm tra chữ ký giám đốc.',
      '- [x] Gửi hướng dẫn ngày đầu tiên (D-1)',
      '',
      '## Ngày nhận việc & tháng đầu',
      '- [ ] Định hướng văn hóa & công cụ (Day 1)',
      '- [ ] Đánh giá mục tiêu tuần đầu (Week 1)',
      '- [ ] Họp tổng kết thử việc tháng 1 (Day 30)',
      '  - Review KPI đã giao',
      '  - Cập nhật kế hoạch tháng 2',
      '',
      '```markdown',
      '- [ ] Ignored checkbox inside code block',
      '```',
    ].join('\n');

    const parsed = parseSopMarkdownSteps(md);
    expect(parsed.strategy).toBe('checklist');
    expect(parsed.truncated).toBe(false);
    expect(parsed.steps).toHaveLength(5);

    expect(parsed.steps[0]).toMatchObject({
      title: 'Chuẩn bị hợp đồng & máy tính (D-3)',
      sectionTitle: 'Trước ngày nhận việc',
      relativeWorkingDays: -3,
      checklistItems: ['Ký thư mời nhận việc', 'Cấp email công ty và tài khoản Ludy'],
      defaultAssigneePositionId: null,
    });
    expect(parsed.steps[0]?.description).toContain('Trước ngày nhận việc');
    expect(parsed.steps[0]?.description).toContain('Lưu ý kiểm tra chữ ký giám đốc.');

    expect(parsed.steps[1]?.relativeWorkingDays).toBe(-1);
    expect(parsed.steps[2]?.relativeWorkingDays).toBe(0);
    expect(parsed.steps[3]?.relativeWorkingDays).toBe(5);
    expect(parsed.steps[4]).toMatchObject({
      relativeWorkingDays: 22,
      checklistItems: ['Review KPI đã giao', 'Cập nhật kế hoạch tháng 2'],
    });
  });

  it('falls back to numbered steps when no checklist items exist and skips metadata sections', () => {
    const md = [
      '## Mục tiêu',
      '1. Đây chỉ là mục tiêu trong phần metadata.',
      '',
      '## Các bước thực hiện',
      '1. Tiếp nhận yêu cầu khách hàng trong 24 giờ',
      '   - Ghi nhận vào CRM',
      '2. Lập báo giá chi tiết trong 3 ngày làm việc',
      '3. Gửi hợp đồng ký kết (D+5)',
    ].join('\n');

    const parsed = parseSopMarkdownSteps(md);
    expect(parsed.strategy).toBe('numbered');
    expect(parsed.steps).toHaveLength(3);
    expect(parsed.steps[0]).toMatchObject({
      title: 'Tiếp nhận yêu cầu khách hàng trong 24 giờ',
      relativeWorkingDays: 1,
      checklistItems: ['Ghi nhận vào CRM'],
    });
    expect(parsed.steps[1]?.relativeWorkingDays).toBe(3);
    expect(parsed.steps[2]?.relativeWorkingDays).toBe(5);
  });

  it('falls back to ## sections when neither checklists nor numbered lists exist', () => {
    const md = [
      '## Mục tiêu',
      '- Không lấy phần mục tiêu.',
      '',
      '## Bước chuẩn bị dữ liệu',
      '- Thu thập hóa đơn đầu vào',
      '- Kiểm tra sao kê ngân hàng',
      '',
      '## Khóa sổ và nộp tờ khai (5 working days)',
      '- Đối chiếu công nợ',
      '- Ký duyệt báo cáo thuế',
    ].join('\n');

    const parsed = parseSopMarkdownSteps(md);
    expect(parsed.strategy).toBe('headings');
    expect(parsed.steps).toHaveLength(2);
    expect(parsed.steps[0]).toMatchObject({
      title: 'Bước chuẩn bị dữ liệu',
      relativeWorkingDays: 1,
      checklistItems: ['Thu thập hóa đơn đầu vào', 'Kiểm tra sao kê ngân hàng'],
    });
    expect(parsed.steps[1]).toMatchObject({
      title: 'Khóa sổ và nộp tờ khai (5 working days)',
      relativeWorkingDays: 5,
      checklistItems: ['Đối chiếu công nợ', 'Ký duyệt báo cáo thuế'],
    });
  });

  it('returns strategy none for empty or fenced-only content and enforces strict output bounds', () => {
    expect(parseSopMarkdownSteps('')).toEqual({ strategy: 'none', steps: [], truncated: false });
    expect(parseSopMarkdownSteps('   \n```\n- [ ] Hidden\n```\n')).toEqual({
      strategy: 'none',
      steps: [],
      truncated: false,
    });

    const manySteps = Array.from({ length: SOP_PLAYBOOK_STEPS_MAX + 15 }, (_, i) => `- [ ] Step ${i + 1}`).join('\n');
    const bounded = parseSopMarkdownSteps(manySteps);
    expect(bounded.strategy).toBe('checklist');
    expect(bounded.steps).toHaveLength(SOP_PLAYBOOK_STEPS_MAX);
    expect(bounded.truncated).toBe(true);

    const longTitle = 'A'.repeat(SOP_STEP_TITLE_MAX + 40);
    const manySubItems = Array.from({ length: SOP_STEP_CHECKLIST_ITEMS_MAX + 10 }, (_, i) => `  - Sub ${i + 1}`).join(
      '\n',
    );
    const cappedStep = parseSopMarkdownSteps(`- [ ] **${longTitle}**\n${manySubItems}`);
    expect(cappedStep.steps[0]?.title.length).toBeLessThanOrEqual(SOP_STEP_TITLE_MAX);
    expect(cappedStep.steps[0]?.checklistItems).toHaveLength(SOP_STEP_CHECKLIST_ITEMS_MAX);
  });

  it('handles adversarial heading whitespace in linear time without ReDoS backtracking', () => {
    const adversarial = `# a${' '.repeat(50_000)}!\n- [ ] Real step`;
    const started = Date.now();
    const parsed = parseSopMarkdownSteps(adversarial);
    expect(Date.now() - started).toBeLessThan(200);
    expect(parsed.strategy).toBe('checklist');
    expect(parsed.steps).toHaveLength(1);
    expect(parsed.steps[0]?.title).toBe('Real step');
  });

  it('infers deterministic relative working days from VN and EN timing hints', () => {
    expect(inferRelativeWorkingDays('Chuẩn bị hồ sơ (D-3)', 1)).toBe(-3);
    expect(inferRelativeWorkingDays('Gửi báo cáo T+4', 1)).toBe(4);
    expect(inferRelativeWorkingDays('Hoàn tất trong 5 ngày làm việc', 1)).toBe(5);
    expect(inferRelativeWorkingDays('Submit receipts within 3 working days', 1)).toBe(3);
    expect(inferRelativeWorkingDays('Orientation (Day 1)', 2)).toBe(0);
    expect(inferRelativeWorkingDays('Check-in (Week 2)', 2)).toBe(10);
    expect(inferRelativeWorkingDays('Review (Tuần 1)', 2)).toBe(5);
    expect(inferRelativeWorkingDays('Review thử việc (Day 30)', 2)).toBe(22);
    expect(inferRelativeWorkingDays('Review thử việc (Day 60)', 2)).toBe(44);
    expect(inferRelativeWorkingDays('Phản hồi trong 48 giờ', 5)).toBe(2);
    expect(inferRelativeWorkingDays('Bước không có mốc thời gian', 7)).toBe(7);
  });
});

describe('SOP Playbook contract schemas (#10092)', () => {
  const sampleId = '00000000-0000-4000-8000-000000000001';

  it('requires either steps or sourceNoteId on create and rejects empty updates', () => {
    expect(zSopPlaybookCreateInput.safeParse({ name: 'Monthly close' }).success).toBe(false);
    expect(zSopPlaybookCreateInput.safeParse({ name: 'Monthly close', sourceNoteId: sampleId }).success).toBe(true);
    expect(
      zSopPlaybookCreateInput.safeParse({
        name: 'Monthly close',
        cadence: 'month_end',
        steps: [{ title: 'Reconcile bank', relativeWorkingDays: -2, checklistItems: ['Download statement'] }],
      }).success,
    ).toBe(true);

    expect(zSopPlaybookUpdateInput.safeParse({ playbookId: sampleId }).success).toBe(false);
    expect(zSopPlaybookUpdateInput.safeParse({ playbookId: sampleId, syncFromSourceNote: true }).success).toBe(true);
    expect(zSopPlaybookUpdateInput.safeParse({ playbookId: sampleId, active: false }).success).toBe(true);
  });

  it('rejects unknown fields, invalid cadences, and out-of-range offsets', () => {
    expect(SOP_PLAYBOOK_CADENCES).toContain('month_end');
    expect(zSopPlaybookStep.safeParse({ title: 'Valid', relativeWorkingDays: 400 }).success).toBe(false);
    expect(zSopPlaybookStep.safeParse({ title: 'Valid', unknownKey: 1 }).success).toBe(false);
    expect(zSopPlaybookScheduleConfig.safeParse({ dayOfMonth: 29 }).success).toBe(false);
    expect(zSopPlaybookScheduleConfig.safeParse({ dayOfMonth: 15, autoRun: true }).success).toBe(true);
    expect(
      zSopPlaybookRunNowInput.safeParse({
        playbookId: sampleId,
        runKey: '2026-05',
        baseDateOn: '2026-04-29',
        projectVisibility: 'org',
      }).success,
    ).toBe(true);
  });
});
