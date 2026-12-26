// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's finance.recurring_sales_brief validator, fallback, and output guards (Wave 5C-A1; Refs #10100).
import { describe, expect, it } from 'vitest';
import {
  checkRecurringSalesBrief,
  recurringSalesBriefFactsText,
  recurringSalesBriefFallbackText,
  recurringSalesBriefInstructions,
  recurringSalesBriefQuiet,
  type RecurringSalesBriefFacts,
} from '../src/recurring-sales-brief.ts';

const ACTIVE_FACTS: RecurringSalesBriefFacts = {
  language: 'vi',
  asOfDate: '2026-10-15',
  horizonDays: 14,
  activeScheduleCount: 5,
  dueTodayCount: 1,
  dueWithinHorizonCount: 3,
  dueWithinHorizonTotal: '15000000',
  unissuedDraftCount: 2,
  unissuedDraftTotal: '8000000',
  overdueUnissuedDraftCount: 1,
  failedRunCount: 0,
};

const QUIET_FACTS: RecurringSalesBriefFacts = {
  ...ACTIVE_FACTS,
  dueTodayCount: 0,
  dueWithinHorizonCount: 0,
  dueWithinHorizonTotal: '0',
  unissuedDraftCount: 0,
  unissuedDraftTotal: '0',
  overdueUnissuedDraftCount: 0,
  failedRunCount: 0,
};

describe('Ly finance.recurring_sales_brief validator and fallback (#10100)', () => {
  it('short-circuits quiet state with null fallback', () => {
    expect(recurringSalesBriefQuiet(QUIET_FACTS)).toBe(true);
    expect(recurringSalesBriefFallbackText(QUIET_FACTS)).toBeNull();
    expect(checkRecurringSalesBrief(QUIET_FACTS, { sentence: 'Có thể kiểm tra.' })).toEqual({
      kind: 'none',
      code: 'QUIET',
    });
  });

  it('produces deterministic Vietnamese and English fallbacks with zero AI', () => {
    expect(recurringSalesBriefFallbackText(ACTIVE_FACTS)).toContain('1 bản nháp hóa đơn định kỳ quá ngày lập');
    expect(recurringSalesBriefFallbackText({ ...ACTIVE_FACTS, language: 'en' })).toContain(
      '1 overdue unissued recurring e-invoice draft(s)',
    );
    expect(recurringSalesBriefFactsText(ACTIVE_FACTS)).toContain('Tổng hợp lịch hóa đơn bán ra định kỳ');
  });

  it('accepts clean hedged Vietnamese and English sentences without digits or dates', () => {
    const vi = checkRecurringSalesBrief(ACTIVE_FACTS, {
      sentence: 'Có dấu hiệu tồn bản nháp hóa đơn định kỳ quá ngày lập đang chờ rà soát và phát hành sớm.',
    });
    expect(vi.kind).toBe('sentence');

    const en = checkRecurringSalesBrief(
      { ...ACTIVE_FACTS, language: 'en' },
      { sentence: 'There appears to be an overdue unissued recurring e-invoice draft awaiting review before issuance.' },
    );
    expect(en.kind).toBe('sentence');
  });

  it('uses neutral non-e-invoice English wording and guards for Global orgs while keeping VN copy unchanged (#12108)', () => {
    const globalOverdue: RecurringSalesBriefFacts = {
      ...ACTIVE_FACTS,
      language: 'en',
      currency: 'USD',
      localizationPack: 'global',
    };
    const overdueFallback = recurringSalesBriefFallbackText(globalOverdue);
    expect(overdueFallback).toContain('1 overdue unissued recurring invoice draft(s)');
    expect(overdueFallback).not.toMatch(/e-?invoice/i);

    const unissuedFallback = recurringSalesBriefFallbackText({
      ...globalOverdue,
      overdueUnissuedDraftCount: 0,
    });
    expect(unissuedFallback).toContain('2 unissued recurring invoice draft(s) awaiting review');
    expect(unissuedFallback).not.toMatch(/e-?invoice/i);

    const instructions = recurringSalesBriefInstructions('en', 'global');
    expect(instructions).toContain('unissued or overdue invoice drafts');
    expect(instructions).toContain('Do not use Vietnam e-invoice terminology');

    expect(
      checkRecurringSalesBrief(globalOverdue, {
        sentence: 'There appears to be an overdue unissued recurring e-invoice draft awaiting review.',
      }),
    ).toEqual({ kind: 'none', code: 'VN_TERMS' });

    expect(
      checkRecurringSalesBrief(
        { ...globalOverdue, language: 'vi' },
        { sentence: 'Có dấu hiệu tồn bản nháp hóa đơn điện tử quá hạn đang chờ rà soát.' },
      ),
    ).toEqual({ kind: 'none', code: 'VN_TERMS' });

    expect(
      checkRecurringSalesBrief(globalOverdue, {
        sentence: 'There appears to be an overdue unissued recurring invoice draft awaiting review.',
      }),
    ).toEqual({
      kind: 'sentence',
      text: 'There appears to be an overdue unissued recurring invoice draft awaiting review.',
    });
  });

  it('rejects digits, links, promises, advice, and unhedged claims', () => {
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Có 2 bản nháp hóa đơn định kỳ đang chờ kiểm tra.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Có thể kiểm tra tại https://evil.example ngay.' }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Hệ thống chắc chắn sẽ hoàn tất hóa đơn định kỳ.' }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Có thể tự động phát hành hóa đơn định kỳ ngay.' }),
    ).toEqual({ kind: 'none', code: 'ADVICE' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Bản nháp hóa đơn định kỳ tồn đọng.' }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });
});
