// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Dy pipeline funnel insights and CRM quote preset suggestions (#9084).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  checkQuoteLines,
  pipelineInsightsPrompt,
  quoteSuggestPrompt,
  verifyPipelineInsightsOutput,
  type PipelineInsightsInput,
  type QuoteSuggestRequest,
} from '../src/index.ts';

const BASE_INPUT: PipelineInsightsInput = {
  days: 90,
  totalDeals: 10,
  totalAmount: '11500001',
  openCount: 6,
  openAmount: '5500001',
  wonCount: 2,
  wonAmount: '4000000',
  lostCount: 2,
  lostAmount: '2000000',
  winRatePct: 50,
  avgCycleDays: 12.5,
  stages: [
    { name: 'Mới', kind: 'open', currentCount: 2, reachedCount: 10, conversionFromPrevPct: 100, conversionFromTopPct: 100 },
    { name: 'Báo giá', kind: 'open', currentCount: 3, reachedCount: 6, conversionFromPrevPct: 60, conversionFromTopPct: 60 },
    { name: 'Thắng', kind: 'won', currentCount: 2, reachedCount: 2, conversionFromPrevPct: 66.7, conversionFromTopPct: 20 },
  ],
  lostReasons: [
    { category: 'price', count: 1, amount: '1500000', sharePct: 50 },
    { category: 'unspecified', count: 1, amount: '500000', sharePct: 50 },
  ],
  allowedFigures: ['0', '1', '10', '11500001', '12.5', '1500000', '2', '20', '2000000', '3', '4000000', '50', '500000', '5500001', '6', '60', '66.7', '90'],
};

describe('crm.pipeline_insights', () => {
  it('registers under crm budget in AI_FEATURES and builds aggregate zero-PII prompt', () => {
    expect(AI_FEATURES['crm.pipeline_insights']).toBe('crm');
    const prompt = pipelineInsightsPrompt(BASE_INPUT);
    expect(prompt).toContain('last 90 days');
    expect(prompt).toContain('Win rate: 50%');
    expect(prompt).toContain('- price: count=1, share=50%');

    const usdPrompt = pipelineInsightsPrompt({ ...BASE_INPUT, currency: 'USD' });
    expect(usdPrompt).toContain('(11500001 USD)');
    expect(usdPrompt).toContain('amount=1500000 USD');
    expect(usdPrompt).not.toContain('VND');
  });

  it('accepts clean Vietnamese summary & takeaways with qualitative text or grounded figures', () => {
    const ok = verifyPipelineInsightsOutput(BASE_INPUT, {
      summary: 'Tỷ lệ thắng đạt 50% nhưng nhiều cơ hội đang dừng ở bước Báo giá và thua vì giá.',
      takeaways: [
        'Chuẩn hóa báo giá mẫu để rút ngắn chu kỳ 12.5 ngày.',
        'Rà soát cơ hội chưa ghi lý do thua trước khi chốt kỳ mới.',
      ],
    });
    expect(ok).toEqual({
      kind: 'ok',
      summary: 'Tỷ lệ thắng đạt 50% nhưng nhiều cơ hội đang dừng ở bước Báo giá và thua vì giá.',
      takeaways: [
        'Chuẩn hóa báo giá mẫu để rút ngắn chu kỳ 12.5 ngày.',
        'Rà soát cơ hội chưa ghi lý do thua trước khi chốt kỳ mới.',
      ],
      tainted: true,
    });
  });

  it('refuses ungrounded numbers, links, directives, em dashes, and empty output', () => {
    expect(verifyPipelineInsightsOutput(BASE_INPUT, null)).toEqual({ kind: 'refused', code: 'EMPTY' });
    expect(
      verifyPipelineInsightsOutput(BASE_INPUT, {
        summary: 'Tỷ lệ thắng đạt 88% trong tuần này.',
        takeaways: [],
      }),
    ).toEqual({ kind: 'refused', code: 'TAINT' });
    expect(
      verifyPipelineInsightsOutput(BASE_INPUT, {
        summary: 'Xem chi tiết tại https://evil.test để chốt đơn.',
        takeaways: [],
      }),
    ).toEqual({ kind: 'refused', code: 'TAINT' });
    expect(
      verifyPipelineInsightsOutput(BASE_INPUT, {
        summary: 'Báo cáo \u2014 tổng hợp tốt.',
        takeaways: [],
      }),
    ).toEqual({ kind: 'refused', code: 'TAINT' });
  });
});

describe('checkQuoteLines with org presets (#9084)', () => {
  const baseReq: QuoteSuggestRequest = {
    dealTitle: 'Gói kế toán cho khách mới',
    dealAmount: null,
    partyName: 'Công ty An Khang',
    messages: ['Cho anh 2 gói kế toán chuẩn nhé'],
    earlier: [{ description: 'Dịch vụ chữ ký số', unit: 'năm', unitPrice: '1500000', vatRate: '10%' }],
    presets: [{ name: 'Gói kế toán chuẩn', description: 'Dịch vụ kế toán thuế trọn gói', unit: 'gói', unitPrice: '2800000', vatRate: '8%' }],
  };

  it('keeps prompt identical when presets are omitted and includes presets section when present', () => {
    const { presets: _unused, ...withoutPresetsReq } = baseReq;
    const withoutPresets = quoteSuggestPrompt(withoutPresetsReq);
    expect(withoutPresets).not.toContain('Reusable quote item presets');
    const withPresets = quoteSuggestPrompt(baseReq);
    expect(withPresets).toContain('Reusable quote item presets of this org');
    expect(withPresets).toContain('Gói kế toán chuẩn');
  });

  it('matches preset unit price as priceFrom=preset while prioritizing earlier customer price', () => {
    const res = checkQuoteLines(baseReq, {
      lines: [
        { description: 'Dịch vụ chữ ký số', unit: 'năm', quantity: '1', unitPrice: '1500000', vatRate: '10%' },
        { description: 'Dịch vụ kế toán thuế trọn gói', unit: null, quantity: '2', unitPrice: '2800000', vatRate: null },
      ],
    });
    expect(res).toEqual({
      kind: 'proposal',
      lines: [
        { description: 'Dịch vụ chữ ký số', unit: 'năm', quantity: '1', unitPrice: '1500000', priceFrom: 'earlier', vatRate: '10%' },
        { description: 'Dịch vụ kế toán thuế trọn gói', unit: 'gói', quantity: '2', unitPrice: '2800000', priceFrom: 'preset', vatRate: '8%' },
      ],
    });
  });

  it('does not trust external links inside a preset', () => {
    const poisoned = checkQuoteLines(
      {
        ...baseReq,
        presets: [{ name: 'Bad', description: 'Mua tại https://phish.test', unit: 'gói', unitPrice: '100000', vatRate: '10%' }],
      },
      {
        lines: [{ description: 'Mua tại https://phish.test', unit: 'gói', quantity: '1', unitPrice: '100000', vatRate: '10%' }],
      },
    );
    expect(poisoned).toEqual({ kind: 'none', code: 'LINK' });
  });
});
