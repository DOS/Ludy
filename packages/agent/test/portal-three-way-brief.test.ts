// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's zero-PII metered 3-way reconciliation discrepancy brief (Wave 36-2, #13684).
import { describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  buildPortalThreeWayBriefPrompt,
  deterministicPortalThreeWayBriefFallback,
  generatePortalThreeWayBriefWithLy,
  validatePortalThreeWayBriefOutput,
  withAiScope,
  type AiMeter,
  type PortalThreeWayBriefFacts,
} from '../src/index.ts';

const baseFacts: PortalThreeWayBriefFacts = {
  language: 'vi',
  direction: 'purchase',
  period: '2026-11',
  graceDays: 15,
  hasLists: true,
  totalItems: 12,
  matched3way: 7,
  missingInBooks: 2,
  missingInCqt: 1,
  amountMismatch: 1,
  unpaidOrUnmatchedBank: 1,
  unmatchedBankLines: 3,
};

const exhaustedMeter: AiMeter = {
  admit: async () => {
    throw new AiBudgetExhaustedError('org', '2026-12-01T00:00:00Z');
  },
  record: async () => {},
};

describe('portal-three-way-brief (Wave 36-2, #13684)', () => {
  it('projects strictly zero-PII fields into the prompt even when extra PII properties exist at runtime', () => {
    const tainted = {
      ...baseFacts,
      sellerName: 'Cong Ty TNHH Secret',
      taxCode: '0312345678',
      email: 'billing@secret.example',
      invoiceNumber: 'INV-000999',
      amount: '987654321',
      bankDescription: 'Chuyen tien hop dong ABC',
    } as PortalThreeWayBriefFacts;

    const built = buildPortalThreeWayBriefPrompt(tainted);
    const combined = `${built.system}\n${built.prompt}`;

    expect(combined).not.toContain('Secret');
    expect(combined).not.toContain('0312345678');
    expect(combined).not.toContain('billing@secret.example');
    expect(combined).not.toContain('INV-000999');
    expect(combined).not.toContain('987654321');
    expect(combined).not.toContain('Chuyen tien hop dong ABC');
    expect(built.prompt).toContain('missingInBooks=present');
    expect(built.prompt).toContain('amountMismatch=present');
    expect(built.prompt).toContain('Overall severity: critical');
  });

  it('returns deterministic Vietnamese summary and bucket table when AI is off', async () => {
    const res = await generatePortalThreeWayBriefWithLy({ config: null }, baseFacts);
    expect(res.ai).toBe('off');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
    expect(res.severity).toBe('critical');
    expect(res.buckets.find((b) => b.bucket === 'missing_in_books')?.count).toBe(2);
    expect(res.buckets.find((b) => b.bucket === 'amount_mismatch')?.severity).toBe('critical');
    expect(res.summary).toContain('2026-11');
    expect(res.summary).toContain('lệch số tiền');
  });

  it('returns quiet without calling the model when no discrepancies exist', async () => {
    const generator = vi.fn(async () => ({
      output: { summary: 'should not be called' },
      usage: { inputTokens: 10, outputTokens: 10 },
    }));
    const res = await generatePortalThreeWayBriefWithLy(
      { config: null, generator },
      {
        ...baseFacts,
        matched3way: 12,
        missingInBooks: 0,
        missingInCqt: 0,
        amountMismatch: 0,
        unpaidOrUnmatchedBank: 0,
        unmatchedBankLines: 0,
      },
    );
    expect(res.ai).toBe('quiet');
    expect(res.severity).toBe('clean');
    expect(generator).not.toHaveBeenCalled();
  });

  it('falls back deterministically when AI budget is exhausted', async () => {
    const generator = vi.fn(async () => ({
      output: { summary: 'Kỳ 2026-11 nên rà soát 2 mục thiếu trên sổ.' },
      usage: { inputTokens: 20, outputTokens: 15 },
    }));
    const res = await withAiScope({ orgId: 'org-1', meter: exhaustedMeter }, () =>
      generatePortalThreeWayBriefWithLy({ config: null, generator }, baseFacts),
    );
    expect(res.ai).toBe('budget');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
    expect(generator).not.toHaveBeenCalled();
  });

  it('accepts valid hedged words-only Vietnamese output, meters via admit/record, and marks it tainted', async () => {
    const admit = vi.fn(async () => undefined);
    const record = vi.fn(async () => {});
    const spyMeter: AiMeter = { admit, record };
    const summary = 'Nên ưu tiên rà soát các mục lệch số tiền và thiếu trên sổ trước khi đối chiếu các dòng sao kê chưa gắn chứng từ.';
    const generator = vi.fn(async () => ({
      output: { summary },
      usage: { inputTokens: 30, outputTokens: 20 },
    }));
    const res = await withAiScope({ orgId: 'org-1', meter: spyMeter }, () =>
      generatePortalThreeWayBriefWithLy({ config: null, generator }, baseFacts),
    );
    expect(res.ai).toBe('used');
    expect(res.fallback).toBe(false);
    expect(res.tainted).toBe(true);
    expect(res.summary).toBe(summary);
    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledWith(expect.objectContaining({ feature: 'finance.portal_three_way_brief' }));
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('rejects digits, spelled-out counts, scale words, multiline markdown, links, HTML, em dashes, promises, and unhedged outputs', () => {
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên rà soát 3 hóa đơn thiếu trên sổ.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên rà soát hai hóa đơn thiếu trên sổ.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên rà soát -2 hóa đơn thiếu trên sổ.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên rà soát chênh lệch vài triệu.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Should review three million discrepancy.' },
        { ...baseFacts, language: 'en' },
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên rà soát:\n- thiếu trên sổ' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên kiểm tra https://evil.example ngay.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên kiểm tra <b>các mục thiếu</b>.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Nên rà soát \u2014 có mục thiếu.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Hệ thống sẽ tự động xử lý các mục thiếu trên sổ.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: 'Có các mục thiếu trên sổ.' },
        baseFacts,
      ).kind,
    ).toBe('refused');
    expect(
      validatePortalThreeWayBriefOutput(
        { summary: `Nên rà soát ${'chứng từ '.repeat(80)}` },
        baseFacts,
      ).kind,
    ).toBe('refused');
  });

  it('produces English deterministic fallback cleanly', () => {
    const fallback = deterministicPortalThreeWayBriefFallback({ ...baseFacts, language: 'en' });
    expect(fallback.severity).toBe('critical');
    expect(fallback.summary).toContain('2 missing in books');
    expect(fallback.summary).toContain('1 amount mismatch');
  });
});
