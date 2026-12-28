// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic 5-line Vietnamese CFO Flash Report draft (#13401).
import { describe, expect, it } from 'vitest';
import {
  CFO_FLASH_MISSING_DATA_TEXT,
  buildCfoFlashReport,
  formatVndDeterministic,
} from '../src/domain/cfo-flash-report.ts';

describe('buildCfoFlashReport', () => {
  it('formats exact decimal.js amounts into exactly 5 Vietnamese lines and never auto-sends', () => {
    const draft = buildCfoFlashReport({
      period: '2026-11',
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      revenue: '1250000000',
      estimatedProfit: '310500000',
      cashBalance: '890000000',
      receivables: '200000000',
      payables: '150000000',
      taxPayable: '45000000',
      crossAuditRiskBand: 'low_risk',
      hardBlockers: 0,
    });

    expect(draft.status).toBe('draft');
    expect(draft.requiresHumanApproval).toBe(true);
    expect(draft.autoSent).toBe(false);
    expect(draft.lines).toHaveLength(5);
    expect(draft.missingSources).toEqual([]);
    expect(draft.normalizedAmounts.netWorkingDebt).toBe('50000000');
    expect(draft.lines[0]).toContain('1.250.000.000 VND');
    expect(draft.lines[3]).toContain('ròng 50.000.000 VND');
    expect(draft.lines[4]).toContain('rủi ro thấp');
    expect(draft.text).not.toContain('Hỏi Ly');
  });

  it('prints "Chưa có dữ liệu" for missing sources instead of fabricating zeros', () => {
    const draft = buildCfoFlashReport({
      period: '2026-11',
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      revenue: null,
      estimatedProfit: null,
      cashBalance: null,
      receivables: null,
      payables: null,
      taxPayable: null,
      crossAuditRiskBand: null,
      hardBlockers: null,
    });

    expect(draft.lines).toHaveLength(5);
    expect(draft.missingSources).toHaveLength(7);
    for (const line of draft.lines) {
      expect(line).toContain(CFO_FLASH_MISSING_DATA_TEXT);
      expect(line).not.toContain('0 VND');
    }
  });

  it('formats large and negative decimal strings accurately without float rounding', () => {
    expect(formatVndDeterministic('9007199254740993')).toBe('9.007.199.254.740.993 VND');
    expect(formatVndDeterministic('-125000.5')).toBe('-125.000,5 VND');
    expect(formatVndDeterministic('-0.5')).toBe('-0,5 VND');
    expect(formatVndDeterministic('-0')).toBe('0 VND');
  });
});
