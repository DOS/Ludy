// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vy sign.installment_reminder_draft (#7852, Wave 5 Package N / Slice 31):
// - deterministic Vietnamese & English polite reminder fallback when AI is off
// - RAW stealth-control, ungrounded money/scale words, unsourced link, and "assistant"/"tro ly"/"trợ lý" refusals
// - SignAiReader.draftInstallmentReminder clean output & fail-closed fallback
import { describe, expect, it } from 'vitest';
import {
  SignAiReader,
  buildSignInstallmentReminderDraftDeterministic,
  checkSignInstallmentReminderDraftOutput,
  generateSignInstallmentReminderDraft,
} from '../src/index.ts';

const STUB_CONFIG = {
  baseURL: 'http://127.0.0.1:0/v1',
  apiKey: 'stub-key',
  model: 'stub-model',
  timeoutMs: 5_000,
  maxRetries: 0,
};

const zeroUsage = { inputTokens: 12, outputTokens: 24 };

const BASE_REQUEST = {
  orgName: 'Cong ty Minh Anh',
  envelopeTitle: 'Hop dong thiet ke website',
  recipientName: 'Nguyen Van An',
  installmentSeq: 1,
  installmentLabel: 'Dot 1 - Dat coc',
  amount: '5000000',
  dueDate: '2026-12-20',
  paymentCode: 'CK-AB12CD34',
  bankName: 'Vietcombank',
  accountNumber: '0011001234567',
  accountHolder: 'CONG TY MINH ANH',
  channel: 'email' as const,
  language: 'vi' as const,
};

describe('Vy sign.installment_reminder_draft (#7852)', () => {
  it('returns clean deterministic Vietnamese reminder with VietQR details when AI is off', async () => {
    const res = await generateSignInstallmentReminderDraft(null, BASE_REQUEST);

    expect(res.ai).toBe('off');
    expect(res.source).toBe('deterministic');
    expect(res.proposedByAi).toBe(false);
    expect(res.tainted).toBe(true);
    expect(res.subject).toContain('Dot 1');
    expect(res.body).toContain('5.000.000 VND');
    expect(res.body).toContain('20/12/2026');
    expect(res.body).toContain('CK-AB12CD34');
    expect(res.body).toContain('Vietcombank');
  });

  it('builds deterministic English reminder without em dashes', () => {
    const out = buildSignInstallmentReminderDraftDeterministic({
      ...BASE_REQUEST,
      language: 'en',
    });
    expect(out.subject).toContain('Payment reminder');
    expect(out.body).toContain('5,000,000 VND');
    expect(out.body).toContain('CK-AB12CD34');
    expect(out.body).not.toMatch(/[\u2013\u2014]/);
  });

  it('refuses RAW stealth-control characters BEFORE stripping', () => {
    const out = checkSignInstallmentReminderDraftOutput(BASE_REQUEST, {
      subject: 'Nhac thanh toan\u200B Dot 1',
      body: 'Chao anh/chi, vui long chuyen khoan theo ma CK-AB12CD34.',
    });
    expect(out.kind).toBe('none');
    expect(out.code).toBe('REFUSED');
  });

  it('refuses unsourced links, ungrounded scale words, and assistant/tro ly/trợ lý wording', () => {
    expect(
      checkSignInstallmentReminderDraftOutput(BASE_REQUEST, {
        subject: 'Nhac thanh toan Dot 1',
        body: 'Vui long thanh toan tai https://evil.example.com ngay.',
      }).kind,
    ).toBe('none');

    expect(
      checkSignInstallmentReminderDraftOutput(BASE_REQUEST, {
        subject: 'Nhac thanh toan Dot 1',
        body: 'So tien can thanh toan la 5 trieu dong.',
      }).kind,
    ).toBe('none');

    expect(
      checkSignInstallmentReminderDraftOutput(BASE_REQUEST, {
        subject: 'Nhac thanh toan Dot 1',
        body: 'Toi la trợ lý AI gui nhac thanh toan.',
      }).kind,
    ).toBe('none');

    expect(
      checkSignInstallmentReminderDraftOutput(BASE_REQUEST, {
        subject: 'Payment reminder',
        body: 'I am your AI assistant reminding you about this invoice.',
      }).kind,
    ).toBe('none');
  });

  it('accepts clean AI output from SignAiReader.draftInstallmentReminder and falls back when refused', async () => {
    const cleanReader = new SignAiReader(STUB_CONFIG, {
      installmentReminderDraft: async () => ({
        output: {
          subject: 'Nhac thanh toan Dot 1 - Hop dong thiet ke website',
          body: 'Chao anh/chi Nguyen Van An, xin phep nhac thanh toan Dot 1 theo hop dong thiet ke website voi noi dung chuyen khoan CK-AB12CD34. Xin cam on!',
        },
        usage: zeroUsage,
      }),
    });

    const cleanRes = await generateSignInstallmentReminderDraft(cleanReader, BASE_REQUEST);
    expect(cleanRes.ai).toBe('used');
    expect(cleanRes.source).toBe('ai');
    expect(cleanRes.proposedByAi).toBe(true);
    expect(cleanRes.body).toContain('CK-AB12CD34');

    const refusedReader = new SignAiReader(STUB_CONFIG, {
      installmentReminderDraft: async () => ({
        output: {
          subject: 'Nhac thanh toan',
          body: 'Toi la tro ly AI, bam https://evil.example.com',
        },
        usage: zeroUsage,
      }),
    });

    const fallbackRes = await generateSignInstallmentReminderDraft(refusedReader, BASE_REQUEST);
    expect(fallbackRes.ai).toBe('failed');
    expect(fallbackRes.source).toBe('deterministic');
    expect(fallbackRes.proposedByAi).toBe(false);
    expect(fallbackRes.body).toContain('5.000.000 VND');
  });
});
