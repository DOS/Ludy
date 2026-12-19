// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's Tax Calendar Priority Brief validator & deterministic fallback (Wave 5A-1, #9886; Refs #9885).
import { describe, expect, it } from 'vitest';
import {
  checkTaxCalendarBrief,
  deterministicTaxCalendarBriefFallback,
  taxCalendarBriefFactsText,
  type TaxCalendarBriefFacts,
} from '../src/tax-calendar-brief.ts';

const SAMPLE_FACTS: TaxCalendarBriefFacts = {
  language: 'vi',
  horizon: '90d',
  counts: {
    totalItems: 6,
    overdueCount: 1,
    dueSoon7dCount: 2,
    dueSoon30dCount: 4,
    blockedCount: 1,
    attentionCount: 2,
    fctOpenCount: 1,
  },
  urgentItems: [
    {
      obligation: 'vat_return',
      period: '2026-09',
      daysLeft: -2,
      overdue: true,
      readiness: 'blocked',
      blockerCount: 1,
      attentionCount: 0,
    },
    {
      obligation: 'fct_withholding',
      period: '2026-10',
      daysLeft: 5,
      overdue: false,
      readiness: 'attention',
      blockerCount: 0,
      attentionCount: 1,
    },
  ],
};

describe('Ly finance.tax_calendar_brief validator and fallback (#9886)', () => {
  it('accepts a hedged, grounded Vietnamese priority brief with valid obligation/period pairs', () => {
    const res = checkTaxCalendarBrief(SAMPLE_FACTS, {
      summary:
        'Hiện có 1 nghĩa vụ quá hạn và 1 mục đang có điểm chặn. Nên ưu tiên xử lý tờ khai thuế GTGT kỳ 2026-09 và theo dõi hạn thuế nhà thầu FCT trong 5 ngày tới.',
      topActions: [
        {
          obligation: 'vat_return',
          period: '2026-09',
          reason: 'Nên rà soát 1 điểm chặn và hoàn tất kê khai kỳ 2026-09 đang quá hạn 2 ngày.',
        },
        {
          obligation: 'fct_withholding',
          period: '2026-10',
          reason: 'Cần kiểm tra hồ sơ thuế nhà thầu FCT kỳ 2026-10 trước hạn 5 ngày tới.',
        },
      ],
    });

    expect(res.kind).toBe('brief');
    if (res.kind === 'brief') {
      expect(res.topActions).toHaveLength(2);
      expect(res.topActions[0]?.obligation).toBe('vat_return');
    }
  });

  it('refuses unhedged text, links, HTML, promises, ungrounded numbers, and invented obligations/periods', () => {
    expect(
      checkTaxCalendarBrief(SAMPLE_FACTS, {
        summary: 'Có 1 nghĩa vụ quá hạn và 1 mục bị chặn.',
        topActions: [{ obligation: 'vat_return', period: '2026-09', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });

    expect(
      checkTaxCalendarBrief(SAMPLE_FACTS, {
        summary: 'Nên mở https://evil.example/tax để nộp ngay.',
        topActions: [{ obligation: 'vat_return', period: '2026-09', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkTaxCalendarBrief(SAMPLE_FACTS, {
        summary: 'Nên kiểm tra <script>alert(1)</script> tờ khai.',
        topActions: [{ obligation: 'vat_return', period: '2026-09', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });

    expect(
      checkTaxCalendarBrief(SAMPLE_FACTS, {
        summary: 'Nên rà soát và hệ thống sẽ tự nộp tờ khai cho bạn.',
        topActions: [{ obligation: 'vat_return', period: '2026-09', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkTaxCalendarBrief(SAMPLE_FACTS, {
        summary: 'Nên chuẩn bị 55000000 đồng tiền thuế cho kỳ này.',
        topActions: [{ obligation: 'vat_return', period: '2026-09', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Invented period not in urgentItems
    expect(
      checkTaxCalendarBrief(SAMPLE_FACTS, {
        summary: 'Nên ưu tiên rà soát 1 nghĩa vụ quá hạn.',
        topActions: [{ obligation: 'vat_return', period: '2026-12', reason: 'Kiểm tra.' }],
      }),
    ).toEqual({ kind: 'none', code: 'ACTIONS' });
  });

  it('produces a valid deterministic fallback in both Vietnamese and English when AI is off', () => {
    const viFallback = deterministicTaxCalendarBriefFallback(SAMPLE_FACTS);
    expect(checkTaxCalendarBrief(SAMPLE_FACTS, viFallback).kind).toBe('brief');
    expect(viFallback.topActions).toHaveLength(2);

    const enFacts: TaxCalendarBriefFacts = { ...SAMPLE_FACTS, language: 'en' };
    const enFallback = deterministicTaxCalendarBriefFallback(enFacts);
    expect(checkTaxCalendarBrief(enFacts, enFallback).kind).toBe('brief');

    const cleanFacts: TaxCalendarBriefFacts = {
      language: 'vi',
      horizon: '90d',
      counts: {
        totalItems: 3,
        overdueCount: 0,
        dueSoon7dCount: 0,
        dueSoon30dCount: 0,
        blockedCount: 0,
        attentionCount: 0,
        fctOpenCount: 0,
      },
      urgentItems: [],
    };
    const cleanFallback = deterministicTaxCalendarBriefFallback(cleanFacts);
    expect(cleanFallback.topActions).toHaveLength(1);
    expect(cleanFallback.summary.length).toBeGreaterThan(20);
    expect(checkTaxCalendarBrief(cleanFacts, cleanFallback).kind).toBe('brief');
    // Reject arbitrary/empty periods when urgentItems is empty
    expect(
      checkTaxCalendarBrief(cleanFacts, {
        summary: cleanFallback.summary,
        topActions: [{ obligation: 'vat_return', period: '', reason: 'Nên theo dõi lịch thuế.' }],
      }),
    ).toEqual({ kind: 'none', code: 'ACTIONS' });
    expect(
      checkTaxCalendarBrief(cleanFacts, {
        summary: cleanFallback.summary,
        topActions: [{ obligation: 'vat_return', period: '<script>x</script>', reason: 'Nên theo dõi lịch thuế.' }],
      }),
    ).toEqual({ kind: 'none', code: 'ACTIONS' });
  });

  it('formats strictly PII-free facts text without currency amounts', () => {
    const text = taxCalendarBriefFactsText(SAMPLE_FACTS);
    expect(text).toContain('Horizon: 90d');
    expect(text).toContain('overdue=1');
    expect(text).toContain('obligation=fct_withholding');
  });
});
