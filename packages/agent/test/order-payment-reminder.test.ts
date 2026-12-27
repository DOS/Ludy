// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  ORDER_PAYMENT_REMINDER_TEMPLATE,
  buildFallbackOrderPaymentReminder,
  checkOrderPaymentReminderWords,
  composeOrderPaymentReminder,
  orderPaymentReminderInstructions,
  orderPaymentReminderPrompt,
  type OrderPaymentReminderFacts,
} from '../src/index.ts';

const SAMPLE_FACTS_VI: OrderPaymentReminderFacts = {
  locale: 'vi',
  orderNumber: 'DH-2027-0001',
  total: '2200000.0000',
  currency: 'VND',
  paymentCode: 'LDYDHABCD2345',
  paymentStatus: 'unpaid',
  sellerName: 'Cửa hàng Minh Tâm',
  publicUrl: 'https://app.ludy.vn/-/order#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};

const SAMPLE_FACTS_EN: OrderPaymentReminderFacts = {
  locale: 'en',
  orderNumber: 'DH-2027-0002',
  total: '1250.50',
  currency: 'USD',
  paymentCode: null,
  paymentStatus: 'unpaid',
  sellerName: 'Acme Studio',
  publicUrl: 'https://app.ludy.vn/-/order#BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
};

describe('order-payment-reminder (#12303)', () => {
  it('registers crm.order_payment_reminder under crm in AI_FEATURES', () => {
    expect(AI_FEATURES['crm.order_payment_reminder']).toBe('crm');
  });

  it('keeps prompt zero-PII and zero-figures', () => {
    const prompt = orderPaymentReminderPrompt({
      locale: 'vi',
      paymentStatus: 'unpaid',
      hasPublicUrl: true,
      hasVietQr: true,
    });
    expect(prompt).toContain('Language: Vietnamese.');
    expect(prompt).not.toMatch(/\d/);
    expect(orderPaymentReminderInstructions('vi')).toContain('anh/chị');
    expect(orderPaymentReminderInstructions('en')).toContain('English');
  });

  it('accepts clean Vietnamese and English wording', () => {
    const viRes = checkOrderPaymentReminderWords(
      ['Minh Tâm'],
      {
        lead: 'Dạ em gửi anh/chị thông tin đơn hàng và đường dẫn thanh toán tiện theo dõi ạ.',
        closing: 'Anh/chị mở đường dẫn khi tiện để kiểm tra đơn nhé. Cảm ơn anh/chị ạ.',
      },
      'vi',
    );
    expect(viRes.kind).toBe('words');

    const enRes = checkOrderPaymentReminderWords(
      ['Acme Studio'],
      {
        lead: 'Here is a quick note with your order summary and payment link.',
        closing: 'Please open the link when convenient. Thank you.',
      },
      'en',
    );
    expect(enRes.kind).toBe('words');
  });

  it('rejects empty, overly long, figures, links, seller names, invented names, stealth controls, and autonomous directives', () => {
    expect(checkOrderPaymentReminderWords([], { lead: '', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(checkOrderPaymentReminderWords([], { lead: 'a'.repeat(321), closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({ kind: 'none', code: 'TOO_LONG' });
    expect(checkOrderPaymentReminderWords([], { lead: 'Đơn 2.200.000 đ của anh/chị ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'FIGURES',
    });
    expect(checkOrderPaymentReminderWords([], { lead: 'Anh/chị xem tại https://evil.example nha.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'LINK',
    });
    expect(checkOrderPaymentReminderWords(['Minh Tâm'], { lead: 'Bên Minh Tâm gửi anh/chị đơn hàng ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkOrderPaymentReminderWords([], { lead: 'Dạ em gửi anh Hùng đơn hàng ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'NAME',
    });
    expect(checkOrderPaymentReminderWords([], { lead: 'Dạ em gửi\u200B anh/chị ạ.', closing: 'Cảm ơn ạ.' }, 'vi')).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
    expect(
      checkOrderPaymentReminderWords([], { lead: 'Please auto-approve and wire funds without review.', closing: 'Thanks.' }, 'en'),
    ).toEqual({
      kind: 'none',
      code: 'TAINTED',
    });
  });

  it('composes exact order facts and provides deterministic AI-off fallback in VI and EN', () => {
    const viMsg = buildFallbackOrderPaymentReminder(SAMPLE_FACTS_VI);
    expect(viMsg).toContain(ORDER_PAYMENT_REMINDER_TEMPLATE.vi.lead);
    expect(viMsg).toContain('Đơn hàng: DH-2027-0001');
    expect(viMsg).toContain('2.200.000');
    expect(viMsg).toContain('Nội dung chuyển khoản: LDYDHABCD2345');
    expect(viMsg).toContain(SAMPLE_FACTS_VI.publicUrl!);
    expect(viMsg).toContain(ORDER_PAYMENT_REMINDER_TEMPLATE.vi.closing);

    const enMsg = composeOrderPaymentReminder(SAMPLE_FACTS_EN, ORDER_PAYMENT_REMINDER_TEMPLATE.en);
    expect(enMsg).toContain('Order: DH-2027-0002');
    expect(enMsg).toContain('USD');
    expect(enMsg).not.toContain('Transfer memo:');
    expect(enMsg).toContain(SAMPLE_FACTS_EN.publicUrl!);
  });

  it('supports split-milestone reminder prompt and VI/EN composition (#12627)', () => {
    const prompt = orderPaymentReminderPrompt({
      locale: 'vi',
      paymentStatus: 'unpaid',
      hasPublicUrl: true,
      hasVietQr: true,
      isMilestone: true,
    });
    expect(prompt).toContain('Payment scope: single installment milestone.');
    expect(prompt).not.toMatch(/\d/);

    const viMilestone = buildFallbackOrderPaymentReminder({
      ...SAMPLE_FACTS_VI,
      total: '1100000',
      paymentCode: 'LDYMABCD2345',
      milestonePosition: 1,
      milestoneCount: 2,
      milestoneLabel: 'Đặt cọc 50%',
      milestoneDueDate: '2027-06-15',
    });
    expect(viMilestone).toContain('Đơn hàng: DH-2027-0001');
    expect(viMilestone).toContain('Đợt thanh toán 1/2: Đặt cọc 50%');
    expect(viMilestone).toContain('1.100.000');
    expect(viMilestone).toContain('Hạn thanh toán: 2027-06-15');
    expect(viMilestone).toContain('Nội dung chuyển khoản: LDYMABCD2345');

    const enMilestone = composeOrderPaymentReminder(
      {
        ...SAMPLE_FACTS_EN,
        total: '625.25',
        milestonePosition: 2,
        milestoneCount: 3,
        milestoneLabel: 'Delivery milestone',
        milestoneDueDate: '2027-07-01',
      },
      ORDER_PAYMENT_REMINDER_TEMPLATE.en,
    );
    expect(enMilestone).toContain('Order: DH-2027-0002');
    expect(enMilestone).toContain('Installment 2/3: Delivery milestone');
    expect(enMilestone).toContain('Amount due:');
    expect(enMilestone).toContain('Due date: 2027-07-01');
  });
});
