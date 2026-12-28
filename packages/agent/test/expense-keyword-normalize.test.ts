// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional metered AI keyword normalization (Wave 31-2, Refs #13375).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  checkNormalizedKeywordOutput,
  deterministicExpenseKeywords,
  normalizeExpenseKeywordWithAi,
  sanitizeMemoForKeywordAi,
  withAiScope,
  type AiCall,
  type AiConfig,
  type AiMeter,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:0/v1',
  apiKey: 'stub-key',
  model: 'stub-model',
};

function stubMeter(admit?: (call: AiCall) => Promise<void>): { meter: AiMeter; calls: AiCall[] } {
  const calls: AiCall[] = [];
  return {
    calls,
    meter: {
      admit: async (call) => {
        calls.push(call);
        if (admit) await admit(call);
      },
      record: async () => undefined,
    },
  };
}

describe('expense keyword normalizer (packages/agent, #13375)', () => {
  it('registers finance.expense_keyword_normalize under the finance module in AI_FEATURES', () => {
    expect(AI_FEATURES['finance.expense_keyword_normalize']).toBe('finance');
  });

  it('strips emails, URLs, handles, markup, and digit runs before sending to AI', () => {
    const raw = 'CK TT dien luc EVN 0123456789 contact@example.com https://evil.example/x @boss <script>';
    const sanitized = sanitizeMemoForKeywordAi(raw);
    expect(sanitized).not.toMatch(/[0-9]/);
    expect(sanitized).not.toContain('contact@example.com');
    expect(sanitized).not.toContain('https://');
    expect(sanitized).not.toContain('@boss');
    expect(sanitized).not.toContain('<script>');
    expect(deterministicExpenseKeywords(raw)).toBe('dien luc evn');
  });

  it('falls back deterministically when AI is off', async () => {
    const res = await normalizeExpenseKeywordWithAi(null, 'TT hoa don internet thang 12 2026');
    expect(res).toEqual({
      keyword: 'internet',
      source: 'deterministic',
      reason: 'off',
      tainted: false,
    });
  });

  it('meters AI calls and returns tainted validated keywords when within budget', async () => {
    const { meter, calls } = stubMeter();
    let seenPrompt = '';
    const res = await withAiScope({ orgId: 'org-1', meter }, () =>
      normalizeExpenseKeywordWithAi(STUB_CONFIG, 'TT hoa don EVN 0987654321 foo@example.com dien luc', {
        generator: async (p) => {
          seenPrompt = p.prompt;
          return { output: { keyword: 'dien luc' }, usage: { inputTokens: 12, outputTokens: 4 } };
        },
      }),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.feature).toBe('finance.expense_keyword_normalize');
    expect(calls[0]?.module).toBe('finance');
    const tokensLine = seenPrompt.split('\n')[0] ?? '';
    expect(tokensLine).not.toMatch(/[0-9]/);
    expect(tokensLine).not.toContain('foo@example.com');
    expect(res).toEqual({
      keyword: 'dien luc',
      source: 'ai',
      reason: 'ok',
      tainted: true,
    });
  });

  it('falls back deterministically when AI budget is exhausted', async () => {
    const { meter } = stubMeter(async () => {
      throw new AiBudgetExhaustedError('module', null);
    });
    const res = await withAiScope({ orgId: 'org-1', meter }, () =>
      normalizeExpenseKeywordWithAi(STUB_CONFIG, 'Thanh toan cloud hosting 2026', {
        generator: async () => ({ output: { keyword: 'cloud hosting' }, usage: { inputTokens: 5, outputTokens: 2 } }),
      }),
    );
    expect(res).toEqual({
      keyword: 'cloud hosting',
      source: 'deterministic',
      reason: 'budget',
      tainted: false,
    });
  });

  it('strips accented and ALL-CAPS Vietnamese personal recipient names without knownPartyNames', () => {
    expect(sanitizeMemoForKeywordAi('Hoàn tiền cho Nguyễn Văn An điện lực')).not.toMatch(/Nguyễn|Văn|An/);
    expect(sanitizeMemoForKeywordAi('Hoàn tiền cho Nguyễn Văn An điện lực')).toContain('điện lực');
    expect(sanitizeMemoForKeywordAi('Chuyển cho chị Lan tiền văn phòng phẩm')).not.toContain('Lan');
    expect(sanitizeMemoForKeywordAi('Chuyển cho chị Lan tiền văn phòng phẩm')).toContain('văn phòng phẩm');
    expect(sanitizeMemoForKeywordAi('TT cho Anh Nguyễn Văn An')).not.toMatch(/Nguyễn|Văn|An/);
    expect(sanitizeMemoForKeywordAi('CK cho NGUYEN VAN AN dien luc')).not.toMatch(/NGUYEN|VAN|AN/);
    expect(sanitizeMemoForKeywordAi('CK cho NGUYEN VAN AN dien luc')).toContain('dien luc');
  });

  it('refuses unsafe model outputs (digits, links, em dashes, markup)', async () => {
    expect(checkNormalizedKeywordOutput('dien 123')).toBeNull();
    expect(checkNormalizedKeywordOutput('https://evil.vn')).toBeNull();
    expect(checkNormalizedKeywordOutput('foo@example.com')).toBeNull();
    expect(checkNormalizedKeywordOutput('dien \u2014 luc')).toBeNull();
    expect(checkNormalizedKeywordOutput('<system>')).toBeNull();
    expect(checkNormalizedKeywordOutput('Office Supplies')).toBe('office supplies');

    const { meter } = stubMeter();
    const res = await withAiScope({ orgId: 'org-1', meter }, () =>
      normalizeExpenseKeywordWithAi(STUB_CONFIG, 'Hoan tien cho Nguyen Van An dien luc', {
        knownPartyNames: ['Nguyen Van An'],
        generator: async (p) => {
          expect(p.prompt).not.toContain('Nguyen Van An');
          return { output: { keyword: 'visit https://evil.vn 123' }, usage: { inputTokens: 8, outputTokens: 5 } };
        },
      }),
    );
    expect(res).toEqual({
      keyword: 'hoan dien luc',
      source: 'deterministic',
      reason: 'refused',
      tainted: false,
    });
  });
});
