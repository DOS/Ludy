// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vy sign.installment_extract (#7840, Wave 4B Slice 30):
// - deterministic percentage split extraction when AI is off
// - RAW stealth-control, negative amount, unsourced link, and "assistant"/"tro ly" refusals
// - SignAiReader.extractInstallments metering and fallback behavior
import { describe, expect, it } from 'vitest';
import {
  SignAiReader,
  checkSignInstallmentExtractOutput,
  extractSignInstallmentsDeterministic,
  generateSignInstallmentExtract,
  type AgentConfig,
} from '../src/index.ts';

const STUB_CONFIG: AgentConfig = {
  baseUrl: 'http://127.0.0.1:0/v1',
  apiKey: 'stub-key',
  model: 'stub-model',
  timeoutMs: 5_000,
  maxRetries: 0,
};

const zeroUsage = { inputTokens: 10, outputTokens: 20 };

describe('Vy sign.installment_extract (#7840)', () => {
  it('extracts deterministic 30/40/30 split with exact Decimal remainder on last milestone when AI is off', async () => {
    const res = await generateSignInstallmentExtract(null, {
      envelopeTitle: 'Hop dong thiet ke thuong hieu',
      contractText: 'Dieu 3: Thanh toan 3 dot: Dot 1 dat coc 30%, Dot 2 ban giao 40%, Dot 3 nghiem thu 30%.',
      totalAmountHint: '10000001',
      language: 'vi',
    });

    expect(res.ai).toBe('off');
    expect(res.source).toBe('deterministic');
    expect(res.proposedByAi).toBe(false);
    expect(res.tainted).toBe(true);
    expect(res.items).toHaveLength(3);
    expect(res.items.map((i) => i.amount)).toEqual(['3000000', '4000000', '3000001']);
  });

  it('returns empty items with guidance note when contract has no percentage split', () => {
    const res = extractSignInstallmentsDeterministic({
      envelopeTitle: 'Hop dong khung',
      contractText: 'Hai ben thoa thuan thanh toan theo tung don hang.',
      totalAmountHint: null,
      language: 'en',
    });
    expect(res.items).toEqual([]);
    expect(res.note).toContain('50/50');
  });

  it('refuses RAW stealth-control characters BEFORE stripping', () => {
    const out = checkSignInstallmentExtractOutput(
      {
        envelopeTitle: 'Hop dong dich vu',
        contractText: 'Thanh toan 50% / 50%',
        totalAmountHint: '10000000',
        language: 'vi',
      },
      {
        totalAmount: '10000000',
        note: 'OK',
        items: [
          {
            label: 'Dot 1\u200B - Dat coc',
            amount: '5000000',
            percent: '50',
            dueDate: null,
            dueTrigger: 'Khi ky',
          },
        ],
      },
    );
    expect(out.kind).toBe('none');
    expect(out.code).toBe('REFUSED');
    expect(out.items).toEqual([]);
  });

  it('refuses negative amounts, links, and assistant wording', () => {
    const req = {
      envelopeTitle: 'Hop dong dich vu',
      contractText: 'Thanh toan 50% / 50%',
      totalAmountHint: '10000000',
      language: 'vi' as const,
    };

    expect(
      checkSignInstallmentExtractOutput(req, {
        items: [{ label: 'Dot 1', amount: '-5000000' }],
      }).kind,
    ).toBe('none');

    expect(
      checkSignInstallmentExtractOutput(req, {
        note: 'Xem https://evil.example.com',
        items: [{ label: 'Dot 1', amount: '5000000' }],
      }).kind,
    ).toBe('none');

    expect(
      checkSignInstallmentExtractOutput(req, {
        note: 'Toi la tro ly AI cua ban',
        items: [{ label: 'Dot 1', amount: '5000000' }],
      }).kind,
    ).toBe('none');
  });

  it('accepts clean AI output from SignAiReader.extractInstallments', async () => {
    const reader = new SignAiReader(STUB_CONFIG, {
      installmentExtract: async () => ({
        output: {
          totalAmount: '10000000',
          note: 'Da trich xuat 2 dot thanh toan.',
          items: [
            { label: 'Dot 1 - Dat coc', amount: '3000000', percent: '30', dueDate: '2026-12-20', dueTrigger: 'Khi ky' },
            { label: 'Dot 2 - Nghiem thu', amount: '7000000', percent: '70', dueDate: '2027-01-20', dueTrigger: 'Khi ban giao' },
          ],
        },
        usage: zeroUsage,
      }),
    });

    const res = await generateSignInstallmentExtract(reader, {
      envelopeTitle: 'Hop dong dich vu',
      contractText: 'Thanh toan 30% khi ky va 70% khi ban giao.',
      totalAmountHint: '10000000',
      language: 'vi',
    });

    expect(res.ai).toBe('used');
    expect(res.source).toBe('ai');
    expect(res.proposedByAi).toBe(true);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]?.amount).toBe('3000000');
    expect(res.items[1]?.amount).toBe('7000000');
  });
});
