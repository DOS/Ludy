// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's metered PII-free TT45 Capitalization Guard classifier (issue #10815).
import { describe, expect, it } from 'vitest';
import {
  CapitalizationGuardClassifyCoworker,
  capitalizationGuardClassifyPrompt,
  checkCapitalizationGuardClassifyOutput,
  deterministicCapitalizationGuardClassifyFallback,
  sanitizeCapitalizationDescription,
  type CapGuardClassifyFacts,
} from '../src/capitalization-guard-classify.ts';

describe('TT45 Capitalization Guard Ly classifier (#10815)', () => {
  it('enforces PII-free prompt payloads via PiiShield (zero vendor, MST, bank, phone, email, or exact VND)', () => {
    const raw =
      'HĐ 0000123 - Công ty TNHH Điện Máy Hoàng Minh MST 0100000000 STK 19000000001122 LH 0900000000 sales@example.com - Mua máy lạnh công nghiệp 5HP giá 42.500.000 VND';
    const sanitized = sanitizeCapitalizationDescription(raw, {
      parties: ['Công ty TNHH Điện Máy Hoàng Minh'],
      taxCodes: ['0100000000'],
      bankAccounts: ['19000000001122'],
      phones: ['0900000000'],
      emails: ['sales@example.com'],
    });

    expect(sanitized).toContain('Mua máy lạnh công nghiệp 5HP');
    expect(sanitized).not.toContain('Hoàng Minh');
    expect(sanitized).not.toContain('0100000000');
    expect(sanitized).not.toContain('19000000001122');
    expect(sanitized).not.toContain('0900000000');
    expect(sanitized).not.toContain('sales@example.com');
    expect(sanitized).not.toContain('0000123');
    expect(sanitized).not.toContain('42.500.000');

    // Also strips unaccented company prefixes, passport/CCCD IDs, and formatted comma amounts even without registered knownPii.
    const unaccented = sanitizeCapitalizationDescription(
      'Cong ty TNHH Dien May Beta - Mua may in laser ho chieu AB123456 18,500,000 đ',
    );
    expect(unaccented).toContain('Mua may in laser');
    expect(unaccented).not.toContain('Beta');
    expect(unaccented).not.toContain('AB123456');
    expect(unaccented).not.toContain('18,500,000');

    const prompt = capitalizationGuardClassifyPrompt({
      language: 'vi',
      candidates: [
        {
          row: 1,
          sanitizedDescription: raw,
          amountBand: '30m_to_100m',
          accountPrefix: '642',
        },
      ],
    });
    expect(prompt).toContain('accountPrefix=642');
    expect(prompt).toContain('amountBand=30m_to_100m');
    expect(prompt).not.toContain('0100000000');
    expect(prompt).not.toContain('19000000001122');
    expect(prompt).not.toContain('0900000000');
    expect(prompt).not.toContain('sales@example.com');
    expect(prompt).not.toContain('Hoàng Minh');
  });

  it('strips cap-reclass tags, standalone UUIDs, and English corporate names/suffixes (#11043)', () => {
    const tagged = sanitizeCapitalizationDescription(
      '[cap-reclass:0190a000-0000-7000-8000-000000000001:2] Ref 11111111-2222-4333-8444-555555555555 - Acme Trading Co., Ltd. - Purchase 5HP air conditioner',
    );
    expect(tagged).toContain('Purchase 5HP air conditioner');
    expect(tagged).not.toMatch(/cap-reclass/i);
    expect(tagged).not.toContain('0190a000');
    expect(tagged).not.toContain('11111111');
    expect(tagged).not.toContain('Acme');
    expect(tagged).not.toMatch(/\bLtd\b/i);

    const suffixes = [
      ['Purchase server from TechVision LLC', 'Purchase server', 'TechVision', 'LLC'],
      ['FPT Software JSC, Mua may chu Dell', 'Mua may chu Dell', 'FPT Software', 'JSC'],
      ['Buy MacBook Pro - Apple Inc.', 'Buy MacBook Pro', 'Apple', 'Inc'],
      ['Software license (Global Solutions Corp.)', 'Software license', 'Global Solutions', 'Corp'],
      ['CloudHost Ltd - Rack server', 'Rack server', 'CloudHost', 'Ltd'],
    ] as const;
    for (const [input, kept, vendor, suffix] of suffixes) {
      const cleaned = sanitizeCapitalizationDescription(input);
      expect(cleaned, input).toContain(kept);
      expect(cleaned, input).not.toContain(vendor);
      expect(cleaned, input).not.toContain(suffix);
    }

    // Normal words starting with inc/corp must not be stripped.
    const safeWords = sanitizeCapitalizationDescription('Incorporation and Corporate registration fee');
    expect(safeWords).toContain('Incorporation');
    expect(safeWords).toContain('Corporate');

    // Invoice numbers containing INC/JSC/LLC/LTD prefixes must be stripped completely (never leak digits).
    const invInc = sanitizeCapitalizationDescription('Invoice INC-12345 - Purchase server');
    expect(invInc).toBe('Purchase server');
    expect(invInc).not.toContain('12345');

    // Preposition-introduced vendor before a delimiter must preserve the leading asset description.
    const prepBeforeDash = sanitizeCapitalizationDescription('Mua máy tính từ TechVision LLC - 50.000.000 VND');
    expect(prepBeforeDash).toContain('Mua máy tính');
    expect(prepBeforeDash).not.toContain('TechVision');
    expect(prepBeforeDash).not.toContain('50.000.000');

    // Trailing comma before English corporate suffix ("Acme, Inc.") must strip vendor name cleanly.
    const commaInc = sanitizeCapitalizationDescription('Mua máy tính Acme, Inc.');
    expect(commaInc).toBe('Mua máy tính');
    expect(commaInc).not.toContain('Acme');
  });

  it('validates verdicts, TT45/TT96 useful-life month bounds, and advisory wording strictly', () => {
    const facts: CapGuardClassifyFacts = {
      language: 'vi',
      candidates: [
        {
          row: 1,
          sanitizedDescription: 'Mua máy chủ server Dell PowerEdge',
          amountBand: '30m_to_100m',
          accountPrefix: '642',
        },
        {
          row: 2,
          sanitizedDescription: 'Bảo hiểm tài sản văn phòng 12 tháng',
          amountBand: '10m_to_15m',
          accountPrefix: '642',
        },
        {
          row: 3,
          sanitizedDescription: 'Dịch vụ chạy quảng cáo marketing tháng 03',
          amountBand: '30m_to_100m',
          accountPrefix: '641',
        },
      ],
    };

    const ok = checkCapitalizationGuardClassifyOutput(facts, {
      items: [
        {
          row: 1,
          verdict: 'tscd_211_213',
          usefulLifeMonths: 48,
          confidence: 'high',
          reason: 'Gợi ý vốn hóa TSCĐ vào TK 2111 theo TT 45/2013 và TT 133/2016 với thời gian khấu hao 48 tháng.',
        },
        {
          row: 2,
          verdict: 'prepaid_242',
          usefulLifeMonths: 12,
          confidence: 'medium',
          reason: 'Gợi ý phân bổ chi phí trả trước qua TK 242 trong 12 tháng theo TT 96.',
        },
        {
          row: 3,
          verdict: 'valid_period_service',
          usefulLifeMonths: null,
          confidence: 'medium',
          reason: 'Gợi ý đây có thể là chi phí dịch vụ marketing trong kỳ hợp lệ, cần kiểm tra nghiệm thu.',
        },
      ],
    });

    expect(ok.kind).toBe('suggestions');
    if (ok.kind === 'suggestions') {
      expect(ok.items[0]?.confidence).toBe('medium'); // AI 'high' capped to 'medium'
      expect(ok.items[0]?.usefulLifeMonths).toBe(48);
      expect(ok.items[1]?.verdict).toBe('prepaid_242');
      expect(ok.items[2]?.verdict).toBe('valid_period_service');
      expect(ok.items[2]?.usefulLifeMonths).toBeNull();
    }

    // Out-of-bounds usefulLifeMonths must be refused.
    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'vi', candidates: [facts.candidates[0]!] },
        {
          items: [
            {
              row: 1,
              verdict: 'tscd_211_213',
              usefulLifeMonths: 24,
              confidence: 'medium',
              reason: 'Gợi ý vốn hóa TSCĐ vào TK 211 theo TT 45.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'INVALID_USEFUL_LIFE' });

    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'vi', candidates: [{ ...facts.candidates[1]!, row: 1 }] },
        {
          items: [
            {
              row: 1,
              verdict: 'prepaid_242',
              usefulLifeMonths: 48,
              confidence: 'medium',
              reason: 'Gợi ý phân bổ qua TK 242.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'INVALID_USEFUL_LIFE' });

    // Refuses tscd_211_213 verdict on items strictly below 30M VND (Circular 45 threshold invariant).
    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'vi', candidates: [{ ...facts.candidates[1]!, row: 1 }] },
        {
          items: [
            {
              row: 1,
              verdict: 'tscd_211_213',
              usefulLifeMonths: 36,
              confidence: 'medium',
              reason: 'Gợi ý vốn hóa TSCĐ vào TK 2111 theo TT 45.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'INVALID_VERDICT' });

    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'vi', candidates: [{ ...facts.candidates[2]!, row: 1 }] },
        {
          items: [
            {
              row: 1,
              verdict: 'valid_period_service',
              usefulLifeMonths: 12,
              confidence: 'medium',
              reason: 'Gợi ý chi phí dịch vụ trong kỳ.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'INVALID_USEFUL_LIFE' });

    // Promise / auto-post claims and ungrounded amounts must be refused.
    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'vi', candidates: [facts.candidates[0]!] },
        {
          items: [
            {
              row: 1,
              verdict: 'tscd_211_213',
              usefulLifeMonths: 36,
              confidence: 'medium',
              reason: 'Gợi ý đã kết chuyển tự động sang TK 211.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'PROMISE' });

    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'vi', candidates: [facts.candidates[0]!] },
        {
          items: [
            {
              row: 1,
              verdict: 'tscd_211_213',
              usefulLifeMonths: 36,
              confidence: 'medium',
              reason: 'Gợi ý vốn hóa khoản 45000000 đồng vào TK 211.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'UNGROUNDED_NUMBER' });

    // Hardened validateReason checks: NON_ASCII_DIGIT, \p{Cf}, NFKC, UUID_RE, OBFUSCATED_CONTACT, FOREIGN_CURRENCY (#11043).
    const singleFact: CapGuardClassifyFacts = { language: 'vi', candidates: [facts.candidates[0]!] };
    const checkReason = (reason: string) =>
      checkCapitalizationGuardClassifyOutput(singleFact, {
        items: [
          {
            row: 1,
            verdict: 'tscd_211_213',
            usefulLifeMonths: 36,
            confidence: 'medium',
            reason,
          },
        ],
      });

    expect(checkReason('Gợi ý vốn hóa TSCĐ trong ３６ tháng vào TK 211.')).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
    expect(checkReason('Gợi ý vốn hóa TSCĐ\u200B vào TK 211.')).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
    expect(checkReason('Gợi ý vốn hóa TSCĐ \u202E vào TK 211.')).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
    expect(checkReason('Gợi ý xem chứng từ 11111111-2222-4333-8444-555555555555 vào TK 211.')).toEqual({
      kind: 'none',
      code: 'UUID',
    });
    expect(checkReason('Gợi ý liên hệ @ketoan_vip để xác nhận TK 211.')).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(checkReason('Gợi ý gửi bill (at) evil (dot) com trước khi ghi TK 211.')).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(checkReason('Gợi ý vốn hóa tài sản tính theo USD vào TK 211.')).toEqual({
      kind: 'none',
      code: 'CURRENCY',
    });
    // Fullwidth dollar sign and fullwidth markdown caught via NFKC normalization.
    expect(checkReason('Gợi ý vốn hóa tài sản ký hiệu ＄ vào TK 211.')).toEqual({
      kind: 'none',
      code: 'CURRENCY',
    });
    expect(checkReason('Gợi ý ＊＊vốn hóa＊＊ tài sản vào TK 211.')).toEqual({
      kind: 'none',
      code: 'FORMAT',
    });
  });

  it('provides 100% deterministic AI-off fallback with zero false negatives on >= 30M lines', () => {
    const items = deterministicCapitalizationGuardClassifyFallback({
      language: 'vi',
      candidates: [
        {
          row: 1,
          sanitizedDescription: 'Mua laptop MacBook Pro',
          amountBand: '30m_to_100m',
          accountPrefix: '642',
        },
        {
          row: 2,
          sanitizedDescription: 'Dịch vụ marketing Facebook ads',
          amountBand: '30m_to_100m',
          accountPrefix: '641',
        },
        {
          row: 3,
          sanitizedDescription: 'Bảo hiểm tài sản 12 tháng',
          amountBand: '10m_to_15m',
          accountPrefix: '642',
        },
      ],
    });

    expect(items[0]?.verdict).toBe('tscd_211_213');
    expect(items[0]?.usefulLifeMonths).toBe(36);
    // >= 30M service-like item stays tscd_211_213 in deterministic mode (zero false negatives) with low confidence.
    expect(items[1]?.verdict).toBe('tscd_211_213');
    expect(items[1]?.confidence).toBe('low');
    expect(items[2]?.verdict).toBe('prepaid_242');
    expect(items[2]?.usefulLifeMonths).toBe(12);
  });

  it('runs coworker with injected generator and reports usage', async () => {
    let seenPrompt = '';
    let seenTokens = 0;
    const coworker = new CapitalizationGuardClassifyCoworker(
      { baseURL: 'http://localhost:9999/v1', apiKey: 'test', model: 'test' },
      async ({ prompt }) => {
        seenPrompt = prompt;
        return {
          output: {
            items: [
              {
                row: 1,
                verdict: 'valid_period_service',
                usefulLifeMonths: null,
                confidence: 'medium',
                reason: 'Suggested valid period marketing service; please review acceptance minutes.',
              },
            ],
          },
          usage: { inputTokens: 120, outputTokens: 40 },
        };
      },
    );

    const res = await coworker.classify(
      {
        language: 'en',
        candidates: [
          {
            row: 1,
            sanitizedDescription: 'Công ty TNHH Media ABC MST 0100000000 - Digital marketing campaign Q1',
            amountBand: '30m_to_100m',
            accountPrefix: '641',
          },
        ],
      },
      (u) => {
        seenTokens = u.inputTokens + u.outputTokens;
      },
    );

    expect(seenPrompt).not.toContain('0100000000');
    expect(seenPrompt).not.toContain('Media ABC');
    expect(seenTokens).toBe(160);
    expect(res.kind).toBe('suggestions');
    if (res.kind === 'suggestions') {
      expect(res.items[0]?.verdict).toBe('valid_period_service');
    }
  });

  it('supports Global pack accounts (6100/6200/6300/1220), strips foreign currency amounts, and rejects Circular 45 leakage (#12440)', async () => {
    const cleaned = sanitizeCapitalizationDescription(
      'Dell laptops US$3250.75 A$2500 S$1800 HK$9500 USD 2500 €1800 £2000.50 bare 4125.99 from Acme Corp.',
    );
    expect(cleaned).toContain('Dell laptops');
    expect(cleaned).not.toContain('3250.75');
    expect(cleaned).not.toContain('2500');
    expect(cleaned).not.toContain('1800');
    expect(cleaned).not.toContain('9500');
    expect(cleaned).not.toContain('2000.50');
    expect(cleaned).not.toContain('4125.99');
    expect(cleaned).not.toContain('Acme');

    // Unit abbreviation "pcs" (pieces) must NOT trigger IT 36-month useful life; stays 60 months.
    const cncFallback = deterministicCapitalizationGuardClassifyFallback({
      language: 'en',
      isGlobal: true,
      candidates: [
        {
          row: 1,
          sanitizedDescription: 'CNC milling machine, 2 pcs',
          amountBand: '30m_to_100m',
          accountPrefix: '6200',
        },
      ],
    });
    expect(cncFallback[0]?.usefulLifeMonths).toBe(60);

    const globalFacts: CapGuardClassifyFacts = {
      language: 'en',
      candidates: [
        {
          row: 1,
          sanitizedDescription: 'Dell laptops x2 for engineering team',
          amountBand: '15m_to_30m',
          accountPrefix: '6200',
        },
        {
          row: 2,
          sanitizedDescription: 'Rack servers for production cluster',
          amountBand: '30m_to_100m',
          accountPrefix: '6300',
        },
      ],
    };

    const prompt = capitalizationGuardClassifyPrompt(globalFacts);
    expect(prompt).toContain('1500/1600');
    expect(prompt).toContain('1300');
    expect(prompt).toContain('amountBand=below_policy_high');
    expect(prompt).toContain('amountBand=at_or_above_policy_low');
    expect(prompt).not.toMatch(/TT45|TT96|15m_to_30m|30m_to_100m/);

    const fallback = deterministicCapitalizationGuardClassifyFallback(globalFacts);
    expect(fallback).toHaveLength(2);
    expect(fallback[0]?.verdict).toBe('prepaid_242');
    expect(fallback[0]?.reason).toContain('1300');
    expect(fallback[0]?.reason).not.toMatch(/Circular 96|242/);
    expect(fallback[1]?.verdict).toBe('tscd_211_213');
    expect(fallback[1]?.usefulLifeMonths).toBe(36);
    expect(fallback[1]?.reason).toContain('1500/1600');
    expect(fallback[1]?.reason).not.toMatch(/Circular 45|211/);

    // Accepts valid international 1500/1600 and 1300 advisory reasons.
    expect(
      checkCapitalizationGuardClassifyOutput(globalFacts, {
        items: [
          {
            row: 1,
            verdict: 'prepaid_242',
            usefulLifeMonths: 24,
            confidence: 'medium',
            reason: 'Suggested prepaid expense allocation via 1300 over 24 months; review policy.',
          },
          {
            row: 2,
            verdict: 'tscd_211_213',
            usefulLifeMonths: 36,
            confidence: 'medium',
            reason: 'Suggested fixed asset capitalization to 1500 over 36 months; review invoice scope.',
          },
        ],
      }),
    ).toMatchObject({ kind: 'suggestions' });

    // Rejects Circular 45 or TK 211 leakage on Global facts.
    expect(
      checkCapitalizationGuardClassifyOutput(
        { language: 'en', candidates: [globalFacts.candidates[1]!] },
        {
          items: [
            {
              row: 2,
              verdict: 'tscd_211_213',
              usefulLifeMonths: 36,
              confidence: 'medium',
              reason: 'Suggested capitalization to 211 under Circular 45.',
            },
          ],
        },
      ),
    ).toEqual({ kind: 'none', code: 'FORMAT' });

    // Global org on fallback TT133 chart (isGlobal: true, accountPrefix: '642') uses neutral tiers
    // and rejects Circular 45 wording while allowing active TT133 accounts (211/242).
    const fallbackChartFacts: CapGuardClassifyFacts = {
      language: 'en',
      isGlobal: true,
      candidates: [
        {
          row: 1,
          sanitizedDescription: 'Rack server hardware',
          amountBand: '30m_to_100m',
          accountPrefix: '642',
        },
      ],
    };
    const fallbackPrompt = capitalizationGuardClassifyPrompt(fallbackChartFacts);
    expect(fallbackPrompt).toContain('amountBand=at_or_above_policy_low');
    expect(fallbackPrompt).toContain('(211/213)');
    expect(fallbackPrompt).not.toMatch(/TT45|TT96|30m_to_100m/);
    expect(
      checkCapitalizationGuardClassifyOutput(fallbackChartFacts, {
        items: [
          {
            row: 1,
            verdict: 'tscd_211_213',
            usefulLifeMonths: 36,
            confidence: 'medium',
            reason: 'Suggested fixed asset capitalization to 211 over 36 months; review invoice scope.',
          },
        ],
      }),
    ).toMatchObject({ kind: 'suggestions' });
    expect(
      checkCapitalizationGuardClassifyOutput(fallbackChartFacts, {
        items: [
          {
            row: 1,
            verdict: 'tscd_211_213',
            usefulLifeMonths: 36,
            confidence: 'medium',
            reason: 'Suggested fixed asset capitalization under Circular 45 over 36 months.',
          },
        ],
      }),
    ).toEqual({ kind: 'none', code: 'FORMAT' });
  });
});
