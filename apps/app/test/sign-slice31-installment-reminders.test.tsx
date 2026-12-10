// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 5 Package N / Slice 31 installment payment reminders (#7852):
// - deterministic Vietnamese & English reminder text + Zalo OA handoff builder
// - VI/EN i18n parity for sign.installments, commands.sign.installment, and kernelErrors.codes
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import {
  buildInstallmentReminderText,
  buildInstallmentZaloHandoffText,
  formatInstallmentDueDateText,
  formatInstallmentVndText,
} from '../src/lib/sign-installment-reminder.ts';

describe('sign-installment-reminder helpers (#7852)', () => {
  it('formats VND integer strings without float math and formats YYYY-MM-DD dates', () => {
    expect(formatInstallmentVndText('15000000', 'vi')).toBe('15.000.000 VND');
    expect(formatInstallmentVndText('15000000', 'en')).toBe('15,000,000 VND');
    expect(formatInstallmentDueDateText('2026-12-20')).toBe('20/12/2026');
    expect(formatInstallmentDueDateText(null)).toBeNull();
  });

  it('builds polite Vietnamese & English reminder and Zalo OA handoff text with VietQR details', () => {
    const viDraft = buildInstallmentReminderText({
      installmentSeq: 1,
      installmentLabel: 'Đợt 1 - Đặt cọc 50%',
      amount: '15000000',
      dueDate: '2026-12-20',
      paymentCode: 'CK-AB12CD34',
      envelopeTitle: 'Hợp đồng thiết kế website',
      recipientName: 'Nguyễn Văn An',
      bank: {
        bankName: 'Vietcombank',
        accountNumber: '0011001234567',
        accountHolder: 'CONG TY MINH ANH',
      },
      language: 'vi',
    });

    expect(viDraft.subject).toContain('Đợt 1');
    expect(viDraft.body).toContain('15.000.000 VND');
    expect(viDraft.body).toContain('20/12/2026');
    expect(viDraft.body).toContain('Vietcombank');
    expect(viDraft.body).toContain('CK-AB12CD34');

    const zaloText = buildInstallmentZaloHandoffText({
      installmentSeq: 2,
      installmentLabel: 'Đợt 2 - Nghiệm thu',
      amount: '5000000',
      paymentCode: 'CK-ZZ998877',
      language: 'vi',
    });
    expect(zaloText).toContain('5.000.000 VND');
    expect(zaloText).toContain('CK-ZZ998877');
  });

  it('maintains VI/EN i18n parity for installment reminder keys, command labels, and error codes without em dashes', () => {
    expect(Object.keys(vi.sign.installments).sort()).toEqual(Object.keys(en.sign.installments).sort());
    expect(Object.keys(vi.commands.sign.installment).sort()).toEqual(
      Object.keys(en.commands.sign.installment).sort(),
    );
    expect(vi.commands.sign.installment.remind_sweep).toBeTruthy();
    expect(vi.commands.sign.installment.send_reminder).toBeTruthy();
    expect(vi.commands.sign.installment.set_auto_remind).toBeTruthy();
    expect(vi.commands.sign.installment.reminder_draft_source).toBeTruthy();
    expect(vi.kernelErrors.codes.SIGN_INSTALLMENT_NO_RECIPIENT_EMAIL).toBeTruthy();
    expect(en.kernelErrors.codes.SIGN_INSTALLMENT_NO_RECIPIENT_EMAIL).toBeTruthy();

    const serialized = JSON.stringify(vi.sign.installments) + JSON.stringify(en.sign.installments);
    expect(serialized).not.toMatch(/[\u2014]/);
  });
});
