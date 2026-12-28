// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional metered zero-PII CFO Flash Report polish (#13401).
import { describe, expect, it } from 'vitest';
import {
  cfoFlashPolishPrompt,
  checkCfoFlashPolishOutput,
  deterministicCfoFlashPolishFallback,
  draftCfoFlashNoteSafe,
  type CfoFlashPolishFacts,
} from '../src/cfo-flash-report.ts';

const FACTS: CfoFlashPolishFacts = {
  hasRevenue: true,
  hasEstimatedProfit: true,
  hasCashBalance: true,
  hasReceivables: false,
  hasPayables: true,
  hasTaxPayable: true,
  missingSourceCount: 1,
  riskBand: 'needs_review',
  hasHardBlockers: false,
};

describe('cfo-flash-report zero-PII coworker polish', () => {
  it('builds a strictly PII-free prompt with zero raw VND amounts', () => {
    const prompt = cfoFlashPolishPrompt(FACTS);
    expect(prompt).toContain('missingData=yes');
    expect(prompt).toContain('riskBand=needs_review');
    expect(prompt).not.toMatch(/\d/);
    expect(prompt).not.toMatch(/VND|₫/i);
  });

  it('rejects digits, currency symbols, URLs, markdown, HTML, auto-send claims, and unhedged text', () => {
    expect(checkCfoFlashPolishOutput({ note: 'Vui lòng rà soát doanh thu 100 triệu trước khi gửi.' })).toEqual({ kind: 'none', code: 'DIGIT' });
    expect(checkCfoFlashPolishOutput({ note: 'Vui lòng rà soát số tiền VND trước khi gửi.' })).toEqual({ kind: 'none', code: 'CURRENCY' });
    expect(checkCfoFlashPolishOutput({ note: 'Vui lòng rà soát số đồng trước khi gửi.' })).toEqual({ kind: 'none', code: 'CURRENCY' });
    expect(checkCfoFlashPolishOutput({ note: 'Vui lòng xem https://evil.example trước khi gửi.' })).toEqual({ kind: 'none', code: 'LINK' });
    expect(checkCfoFlashPolishOutput({ note: 'Báo cáo đã tự động gửi cho chủ doanh nghiệp, vui lòng kiểm tra.' })).toEqual({ kind: 'none', code: 'PROMISE' });
    expect(checkCfoFlashPolishOutput({ note: '**Vui lòng rà soát** bản nháp.' })).toEqual({ kind: 'none', code: 'FORMAT' });
    expect(checkCfoFlashPolishOutput({ note: 'Bản nháp sẵn sàng.' })).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });

  it('accepts a clean hedged Vietnamese advisory note and provides deterministic AI-off fallback', async () => {
    expect(
      checkCfoFlashPolishOutput({
        note: 'Vui lòng bổ sung số liệu công nợ còn thiếu và rà soát đối chiếu trước khi duyệt gửi báo cáo.',
      }).kind,
    ).toBe('note');

    const fallback = deterministicCfoFlashPolishFallback(FACTS);
    expect(fallback.length).toBeGreaterThan(20);
    expect(fallback).not.toMatch(/\d/);
    expect(fallback).toContain('cần bổ sung');

    const safeOff = await draftCfoFlashNoteSafe(null, FACTS);
    expect(safeOff.fallback).toBe(true);
    expect(safeOff.note).toBe(fallback);

    const safeErr = await draftCfoFlashNoteSafe({ draftNote: async () => { throw new Error('budget'); } }, FACTS);
    expect(safeErr.fallback).toBe(true);
    expect(safeErr.note).toBe(fallback);
  });
});
