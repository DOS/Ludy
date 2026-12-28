// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic 5-line Vietnamese CFO Flash Report draft (#13401).
import { describe, expect, it } from 'vitest';
import {
  CFO_FLASH_MISSING_DATA_TEXT,
  buildCfoFlashReport,
  cfoFlashAccountPrefixes,
  formatMoneyDeterministic,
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
    expect(formatMoneyDeterministic('1250.5', 'usd')).toBe('1.250,5 USD');
  });

  it('formats non-VND book currencies and includes currency in payloadSha256', () => {
    const base = {
      period: '2026-11',
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      revenue: '1000',
      estimatedProfit: '250.5',
      cashBalance: '500',
      receivables: '100',
      payables: '50',
      taxPayable: '0',
      crossAuditRiskBand: 'low_risk' as const,
      hardBlockers: 0,
    };
    const usd = buildCfoFlashReport({ ...base, currency: 'usd' });
    const vnd = buildCfoFlashReport({ ...base, currency: 'VND' });

    expect(usd.currency).toBe('USD');
    expect(usd.lines[0]).toContain('1.000 USD');
    expect(usd.lines[1]).toContain('250,5 USD');
    expect(usd.lines[3]).toContain('ròng 50 USD');
    expect(usd.text).not.toContain('VND');
    expect(usd.payloadSha256).not.toBe(vnd.payloadSha256);
  });

  it('resolves regime-specific account prefixes and excludes TT99 WIP accounts (621/622/623/627)', () => {
    const tt99 = cfoFlashAccountPrefixes('tt99');
    expect(tt99.expenses).toEqual(['632', '635', '641', '642', '811']);
    for (const wip of ['621', '622', '623', '627']) {
      expect(tt99.expenses).not.toContain(wip);
    }
    expect(tt99.expenses).not.toContain('821');
    expect(tt99.cash).toEqual(['111', '112', '113']);

    const tt133 = cfoFlashAccountPrefixes('tt133');
    expect(tt133.expenses).toEqual(['632', '635', '642', '811']);
    expect(tt133.cash).toEqual(['111', '112']);

    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      const intl = cfoFlashAccountPrefixes(regime);
      expect(intl.cash).toEqual(['1000', '1010', '1020']);
      expect(intl.receivables).toEqual(['1100']);
      expect(intl.payables).toEqual(['2000']);
      expect(intl.revenue).toEqual(['4000']);
      expect(intl.deductions).toEqual(['4100']);
      expect(intl.expenses).toEqual(['5000', '6100', '6200', '6300', '7100', '7150', '7900']);
    }
  });
});
