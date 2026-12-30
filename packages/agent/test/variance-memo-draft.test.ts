// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 39-3 metered variance-memo AI prose helper (Refs #13831).
import { describe, expect, it } from 'vitest';
import {
  checkVarianceMemoDraftOutput,
  deterministicVarianceMemoDraftFallback,
  draftVarianceMemoProseSafe,
  maskPiiPreservingTrendAmounts,
  varianceMemoDraftPrompt,
  type VarianceMemoDraftFacts,
} from '../src/variance-memo-draft.ts';

const FACTS: VarianceMemoDraftFacts = {
  period: '2026-11',
  currency: 'VND',
  language: 'vi',
  hasData: true,
  materialCount: 1,
  moderateCount: 0,
  alignedCount: 4,
  zeroBaselineCount: 0,
  missingSourceCount: 1,
  deterministicHeadline: 'Ghi nhận 1 chênh lệch trọng yếu kỳ 2026-11',
  deterministicSummary: 'Cần rà soát chênh lệch 6.000.000 VND (60%) trên TK 133 trước khi khóa sổ.',
  allowedNumericTokens: ['6000000', '60'],
};

describe('variance-memo-draft AI helper', () => {
  it('masks emails, phones, UUIDs, and leading-zero MSTs while preserving monetary amounts and %', () => {
    const raw =
      'Lien he user@example.com sdt 090 123 4567 landline 028-3822-1234 MST: 3123456789 va 0312345678 id 00000000-0000-4000-8000-000000000001 lech 6.000.000 VND (+60%), 1.035.000.000 VND, 84.500.000.000 VND va -15.500.000 VND.';
    const masked = maskPiiPreservingTrendAmounts(raw);
    expect(masked).not.toContain('user@example.com');
    expect(masked).not.toContain('090 123 4567');
    expect(masked).not.toContain('028-3822-1234');
    expect(masked).not.toContain('3123456789');
    expect(masked).not.toContain('0312345678');
    expect(masked).not.toContain('00000000-0000-4000-8000-000000000001');
    expect(masked).toContain('6.000.000 VND');
    expect(masked).toContain('1.035.000.000 VND');
    expect(masked).toContain('84.500.000.000 VND');
    expect(masked).toContain('+60%');
    expect(masked).toContain('-15.500.000 VND');

    // Trailing fractional zero matches canonical server token (6000000.5)
    expect(
      checkVarianceMemoDraftOutput(
        { ...FACTS, allowedNumericTokens: ['6000000.5'] },
        { prose: 'Cần rà soát chênh lệch 6.000.000,50 VND trên TK 133 trước khi khóa sổ.' },
      ).kind,
    ).toBe('prose');

    const prompt = varianceMemoDraftPrompt(FACTS);
    expect(prompt).toContain('6.000.000 VND');
    expect(prompt).toContain('60%');
  });

  it('accepts grounded hedged prose and rejects hallucinated numbers, HTML, links, and promises', () => {
    expect(
      checkVarianceMemoDraftOutput(FACTS, {
        prose: 'Cần rà soát chênh lệch 6.000.000 VND (60%) trên TK 133 trước khi khóa sổ kỳ 2026-11.',
      }).kind,
    ).toBe('prose');

    // US-grouped form of same server-computed figure is accepted.
    expect(
      checkVarianceMemoDraftOutput(FACTS, {
        prose: 'Cần rà soát chênh lệch 6,000,000 VND trên TK 133 trước khi khóa sổ.',
      }).kind,
    ).toBe('prose');

    // Fabricated figure MUST be rejected (including compact/scaled/letter-attached/spelled-out forms).
    for (const bad of [
      'Cần rà soát chênh lệch 9.500.000 VND trên TK 133.',
      'Cần rà soát chênh lệch 3% trên TK 133.',
      'Cần rà soát chênh lệch 4 VND trên TK 133.',
      'Cần rà soát chênh lệch 500M trên TK 133.',
      'Cần rà soát chênh lệch 500tr trên TK 133.',
      'Cần rà soát chênh lệch VND500,000,000 trên TK 133.',
      'Cần rà soát chênh lệch 1 tỷ trên TK 133.',
      'Cần rà soát chênh lệch 511 triệu trên TK 133.',
      'Cần rà soát chênh lệch năm trăm triệu đồng trên TK 133.',
      'Cần rà soát chênh lệch hai mươi lăm triệu đồng trên TK 133.',
      'Please review five million VND variance.',
    ]) {
      expect(checkVarianceMemoDraftOutput(bad.includes('Please') ? { ...FACTS, language: 'en' } : FACTS, { prose: bad })).toEqual({
        kind: 'none',
        code: 'UNGROUNDED_NUMBER',
      });
    }

    // "tỷ lệ" and Unicode Vietnamese words starting with tr/m/k/b (e.g. "1 trọng yếu", "1 trung bình", "1 mục") MUST pass.
    expect(
      checkVarianceMemoDraftOutput(
        { ...FACTS, moderateCount: 1, missingSourceCount: 1 },
        {
          prose: 'Cần rà soát 1 trọng yếu, 1 trung bình và 1 mục thiếu nguồn với tỷ lệ chênh lệch 60% trên TK 133 trước khi khóa sổ.',
        },
      ).kind,
    ).toBe('prose');

    expect(
      checkVarianceMemoDraftOutput(FACTS, {
        prose: 'Cần rà soát <b>ngay</b> chênh lệch 6.000.000 VND.',
      }),
    ).toEqual({ kind: 'none', code: 'HTML' });

    expect(
      checkVarianceMemoDraftOutput(FACTS, {
        prose: 'Cần rà soát tại https://evil.test để xem số liệu.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });

    expect(
      checkVarianceMemoDraftOutput(FACTS, {
        prose: 'Đã tự động hạch toán xong chênh lệch, vui lòng yên tâm.',
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkVarianceMemoDraftOutput(FACTS, {
        prose: 'Mọi thứ đã hoàn tất.',
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });

  it('falls back deterministically when AI is off, fails, or org has no data', async () => {
    const off = await draftVarianceMemoProseSafe(null, FACTS);
    expect(off.fallback).toBe(true);
    expect(off.prose).toBe(deterministicVarianceMemoDraftFallback(FACTS));

    const err = await draftVarianceMemoProseSafe(
      {
        draftProse: async () => {
          throw new Error('budget exhausted');
        },
      },
      FACTS,
    );
    expect(err.fallback).toBe(true);
    expect(err.prose).toBe(FACTS.deterministicSummary);

    const noDataFacts: VarianceMemoDraftFacts = { ...FACTS, hasData: false };
    const noData = await draftVarianceMemoProseSafe(
      {
        draftProse: async () => ({ kind: 'prose', prose: 'should not be called' }),
      },
      noDataFacts,
    );
    expect(noData.fallback).toBe(true);
    expect(noData.prose).toContain('Chưa có dữ liệu');
  });
});
