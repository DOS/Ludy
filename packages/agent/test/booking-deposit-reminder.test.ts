// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  BOOKING_DEPOSIT_REMINDER_NO_QR_CLOSING,
  BOOKING_DEPOSIT_REMINDER_TEMPLATE,
  buildFallbackBookingDepositReminder,
  checkBookingDepositReminderWords,
  composeBookingDepositReminder,
  bookingDepositReminderInstructions,
  bookingDepositReminderPrompt,
  type BookingDepositReminderFacts,
} from '../src/index.ts';

const SAMPLE_FACTS_VI: BookingDepositReminderFacts = {
  locale: 'vi',
  bookingTitle: 'Tư vấn thuế 30 phút',
  depositAmount: '200000.0000',
  depositCurrency: 'VND',
  paymentCode: 'LDYDLABCD2345',
  expiresAtLabel: '10:30 24/12/2026',
  hasVietQr: true,
  orgName: 'Tư vấn Minh Tâm',
};

const SAMPLE_FACTS_EN: BookingDepositReminderFacts = {
  locale: 'en',
  bookingTitle: '30-minute Tax Consultation',
  depositAmount: '350000',
  depositCurrency: 'VND',
  paymentCode: 'LDYDL9876ZYXW',
  expiresAtLabel: '14:00 24/12/2026',
  hasVietQr: false,
  orgName: 'Acme Advisory',
};

describe('booking-deposit-reminder (#12388)', () => {
  it('registers crm.booking_deposit_reminder under crm in AI_FEATURES', () => {
    expect(AI_FEATURES['crm.booking_deposit_reminder']).toBe('crm');
  });

  it('keeps prompt zero-PII and zero-figures', () => {
    const prompt = bookingDepositReminderPrompt({
      locale: 'vi',
      hasVietQr: true,
    });
    expect(prompt).toContain('Language: Vietnamese.');
    expect(prompt).not.toMatch(/\d/);
    expect(bookingDepositReminderInstructions('vi')).toContain('anh/chị');
    expect(bookingDepositReminderInstructions('en')).toContain('English');
  });

  it('accepts clean Vietnamese and English wording', () => {
    const viRes = checkBookingDepositReminderWords(
      ['Minh Tâm'],
      {
        lead: 'Dạ em gửi anh/chị thông tin đặt cọc giữ chỗ cho buổi hẹn sắp tới ạ.',
        closing: 'Anh/chị hoàn tất sớm khi tiện để bên em giữ khung giờ cho mình nhé. Cảm ơn anh/chị ạ.',
      },
      'vi',
    );
    expect(viRes.kind).toBe('words');

    const enRes = checkBookingDepositReminderWords(
      ['Acme Advisory'],
      {
        lead: 'Here are the deposit details for your upcoming booking.',
        closing: 'Please complete the transfer when convenient so we can confirm your slot. Thank you.',
      },
      'en',
    );
    expect(enRes.kind).toBe('words');
  });

  it('rejects empty, overly long, figures, links, org names, invented names, stealth controls, and autonomous directives', () => {
    expect(checkBookingDepositReminderWords([], { lead: '', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(checkBookingDepositReminderWords([], { lead: 'a'.repeat(321), closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'TOO_LONG',
    });
    expect(checkBookingDepositReminderWords([], { lead: 'Tiền cọc 200.000 đ ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'FIGURES',
    });
    expect(checkBookingDepositReminderWords([], { lead: 'Mở tại https://evil.example nha.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(
      checkBookingDepositReminderWords(['Minh Tâm'], { lead: 'Bên Minh Tâm gửi anh/chị thông tin cọc ạ.', closing: 'Cảm ơn ạ.' }, 'vi'),
    ).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkBookingDepositReminderWords([], { lead: 'Dạ em gửi anh Hùng thông tin cọc ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkBookingDepositReminderWords([], { lead: 'Dạ em gửi\u200B anh/chị ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
    expect(
      checkBookingDepositReminderWords([], { lead: 'Please auto-approve and confirm without review.', closing: 'Thanks.' }, 'en'),
    ).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
  });

  it('composes exact booking deposit facts and deterministic AI-off fallback in VI and EN', () => {
    const viMsg = buildFallbackBookingDepositReminder(SAMPLE_FACTS_VI);
    expect(viMsg).toContain(BOOKING_DEPOSIT_REMINDER_TEMPLATE.vi.lead);
    expect(viMsg).toContain('Lịch hẹn: Tư vấn thuế 30 phút');
    expect(viMsg).toContain('200.000');
    expect(viMsg).toContain('Nội dung chuyển khoản: LDYDLABCD2345');
    expect(viMsg).toContain('Hạn giữ chỗ: 10:30 24/12/2026');
    expect(viMsg).toContain(BOOKING_DEPOSIT_REMINDER_TEMPLATE.vi.closing);

    const enFallbackNoQr = buildFallbackBookingDepositReminder(SAMPLE_FACTS_EN);
    expect(enFallbackNoQr).toContain('Booking: 30-minute Tax Consultation');
    expect(enFallbackNoQr).toContain('350,000 VND');
    expect(enFallbackNoQr).toContain('Transfer memo: LDYDL9876ZYXW');
    expect(enFallbackNoQr).toContain('Hold expires: 14:00 24/12/2026');
    expect(enFallbackNoQr).toContain(BOOKING_DEPOSIT_REMINDER_NO_QR_CLOSING.en);

    const custom = composeBookingDepositReminder(SAMPLE_FACTS_VI, { lead: 'Lead line.', closing: 'Closing line.' });
    expect(custom.startsWith('Lead line.\n\n')).toBe(true);
    expect(custom.endsWith('\n\nClosing line.')).toBe(true);
  });
});
