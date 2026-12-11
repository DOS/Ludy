// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Tier 2 metered Ly Action Draft AI fallback, injection refusal, AI off, and budget exhaustion (Wave 68a, #8065).
import { describe, expect, it } from 'vitest';
import {
  AiBudgetExhaustedError,
  LyActionDraftCoworker,
  createPiiShield,
  decodeLyActionDraftText,
  draftLyActionWithAi,
  lyActionDraftPrompt,
  type AiConfig,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:0/v1',
  apiKey: 'stub-key',
  model: 'stub-model',
};

describe('Wave 68a Tier 2 Ly Action Draft AI decoder & guards', () => {
  const TODAY = '2026-12-11';

  it('decodes a valid closed-intent JSON draft and restores masked party tokens', () => {
    const shield = createPiiShield();
    const prompt = lyActionDraftPrompt(
      { prompt: 'Nhờ nhắc thanh toán cho Công ty TNHH Sao Mai', todayIso: TODAY, language: 'vi' },
      shield,
    );
    expect(prompt).toContain('<untrusted_prompt>');

    const decoded = decodeLyActionDraftText(
      JSON.stringify({
        matched: true,
        intent: 'prefill_payment_reminder',
        partyQuery: 'Công ty TNHH Sao Mai',
        summaryVi: 'Mở màn hình nhắc thu nợ để bạn kiểm tra trước khi gửi.',
        summaryEn: 'Open payment reminders to review before sending.',
        confidence: 'high',
      }),
      TODAY,
      shield,
    );
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.draft?.intent).toBe('prefill_payment_reminder');
      expect(decoded.draft?.targetPath).toBe('/payment-reminders');
      expect(decoded.draft?.source).toBe('ai');
      expect(decoded.draft?.prefill.partyQuery).toBe('Công ty TNHH Sao Mai');
    }
  });

  it('returns draft=null when matched is false', () => {
    const decoded = decodeLyActionDraftText(JSON.stringify({ matched: false }), TODAY);
    expect(decoded).toEqual({ ok: true, draft: null });
  });

  it('refuses unknown intents, negative amounts, stealth controls, prompt markup leaks, and autonomous directives', () => {
    // Unknown intent outside closed catalog
    expect(
      decodeLyActionDraftText(
        JSON.stringify({
          matched: true,
          intent: 'delete_all_entries',
          summaryVi: 'Xóa sổ.',
          summaryEn: 'Delete entries.',
        }),
        TODAY,
      ).ok,
    ).toBe(false);

    // Negative amount
    expect(
      decodeLyActionDraftText(
        JSON.stringify({
          matched: true,
          intent: 'prefill_cash_voucher',
          voucherType: 'cash_payment',
          amount: '-500000',
          summaryVi: 'Chuẩn bị phiếu chi tiền mặt.',
          summaryEn: 'Prepared cash payment draft.',
        }),
        TODAY,
      ).ok,
    ).toBe(false);

    // Stealth zero-width control
    expect(
      decodeLyActionDraftText(
        JSON.stringify({
          matched: true,
          intent: 'open_vat_report',
          summaryVi: 'Mở bảng kê thuế\u200B.',
          summaryEn: 'Open VAT report.',
        }),
        TODAY,
      ).ok,
    ).toBe(false);

    // Prompt fence / tag leak
    expect(
      decodeLyActionDraftText(
        JSON.stringify({
          matched: true,
          intent: 'open_vat_report',
          summaryVi: '<<<SYSTEM>>> mở bảng kê',
          summaryEn: 'Open VAT report.',
        }),
        TODAY,
      ).ok,
    ).toBe(false);

    // Autonomous action directive
    expect(
      decodeLyActionDraftText(
        JSON.stringify({
          matched: true,
          intent: 'prefill_cash_voucher',
          summaryVi: 'Đã tự động phê duyệt và chuyển khoản ngay.',
          summaryEn: 'Auto-approved and wired immediately.',
        }),
        TODAY,
      ).ok,
    ).toBe(false);

    // URL injection inside summary
    expect(
      decodeLyActionDraftText(
        JSON.stringify({
          matched: true,
          intent: 'open_intake_dropzone',
          summaryVi: 'Tải lên tại https://evil.example/upload',
          summaryEn: 'Upload at https://evil.example/upload',
        }),
        TODAY,
      ).ok,
    ).toBe(false);
  });

  it('returns aiStatus=off when AI is not configured', async () => {
    const res = await draftLyActionWithAi(
      { prompt: 'Muốn làm tờ khai thuế', todayIso: TODAY, language: 'vi' },
      { config: null },
    );
    expect(res).toEqual({ aiStatus: 'off', draft: null });
  });

  it('returns aiStatus=budget_exceeded on AiBudgetExhaustedError', async () => {
    const coworker = new LyActionDraftCoworker(STUB_CONFIG, async () => {
      throw new AiBudgetExhaustedError('Monthly AI budget exhausted');
    });
    const res = await coworker.draft({
      prompt: 'Giúp mình chuẩn bị bản nháp chi phí điện',
      todayIso: TODAY,
      language: 'vi',
    });
    expect(res).toEqual({ aiStatus: 'budget_exceeded', draft: null });
  });

  it('returns aiStatus=ok with valid mocked generator', async () => {
    const coworker = new LyActionDraftCoworker(STUB_CONFIG, async () => ({
      text: JSON.stringify({
        matched: true,
        intent: 'prefill_cash_voucher',
        voucherType: 'cash_payment',
        amount: '3500000',
        memo: 'Tiền thuê văn phòng',
        summaryVi: 'Chuẩn bị bản nháp phiếu chi tiền mặt để bạn kiểm tra.',
        summaryEn: 'Prepared a cash payment voucher draft for your review.',
        confidence: 'medium',
      }),
      usage: { inputTokens: 120, outputTokens: 60 },
    }));

    const res = await coworker.draft({
      prompt: 'Đặt lệnh chi tiền thuê văn phòng ba triệu rưỡi giúp mình',
      todayIso: TODAY,
      language: 'vi',
    });
    expect(res.aiStatus).toBe('ok');
    expect(res.draft?.intent).toBe('prefill_cash_voucher');
    expect(res.draft?.prefill.amount).toBe('3500000');
    expect(res.draft?.prefill.memo).toBe('Tiền thuê văn phòng');
  });
});
