// SPDX-License-Identifier: AGPL-3.0-only
// Dy's sales order payment reminder wording (Wave E1, #12303):
// The model writes ONLY a brief polite lead-in and closing in Vietnamese or English, told zero order facts
// (no order number, no total, no transfer code, no bank note, no URL, no customer or seller name).
// Code validates the words strictly (no digits, links, stealth controls, markup leaks, autonomous directives,
// or invented names) and composes the exact order number, formatted amount, VietQR transfer code, and public
// tracking/payment link around them. Falls back deterministically to fixed templates when AI is off, capped,
// busy, or refused so 100% AI-off parity is guaranteed.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type OrderPaymentReminderLocale = 'vi' | 'en';

export interface OrderPaymentReminderWordsRequest {
  locale: OrderPaymentReminderLocale;
  paymentStatus: 'unpaid' | 'proposed' | 'paid';
  hasPublicUrl: boolean;
  hasVietQr: boolean;
  isMilestone?: boolean;
}

export interface OrderPaymentReminderWords {
  lead: string;
  closing: string;
}

export type OrderPaymentReminderWordsResult =
  | { kind: 'words'; words: OrderPaymentReminderWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface OrderPaymentReminderFacts {
  locale: OrderPaymentReminderLocale;
  orderNumber: string;
  total: string;
  currency: string;
  paymentCode: string | null;
  paymentStatus: 'unpaid' | 'proposed' | 'paid';
  hasVietQr?: boolean;
  sellerName: string;
  publicUrl: string | null;
  milestonePosition?: number | null;
  milestoneCount?: number | null;
  milestoneLabel?: string | null;
  milestoneDueDate?: string | null;
}

export const ORDER_PAYMENT_REMINDER_LEAD_MAX = 320;
export const ORDER_PAYMENT_REMINDER_CLOSING_MAX = 220;

export const ORDER_PAYMENT_REMINDER_TEMPLATE: Readonly<Record<OrderPaymentReminderLocale, OrderPaymentReminderWords>> = {
  vi: {
    lead: 'Dạ em gửi anh/chị thông tin đơn hàng và đường dẫn thanh toán tiện theo dõi ạ.',
    closing: 'Anh/chị bấm vào đường dẫn để xem chi tiết đơn và quét mã VietQR khi tiện nhé. Cảm ơn anh/chị nhiều ạ.',
  },
  en: {
    lead: 'Here are the details and payment link for your order for convenient tracking.',
    closing: 'Please open the link to review your order and complete payment when convenient. Thank you.',
  },
};

export const ORDER_PAYMENT_REMINDER_NO_QR_CLOSING: Readonly<Record<OrderPaymentReminderLocale, string>> = {
  vi: 'Anh/chị bấm vào đường dẫn để xem chi tiết đơn và hướng dẫn thanh toán khi tiện nhé. Cảm ơn anh/chị nhiều ạ.',
  en: 'Please open the link to review your order details and payment instructions when convenient. Thank you.',
};

export function orderPaymentReminderInstructions(locale: OrderPaymentReminderLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a customer payment reminder message that a person will review before sending: a brief polite lead-in before the order facts, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the order number, amount, transfer code, and payment/tracking link between your two pieces; you are given none of them. Never write any digit, amount, date, transfer code, link, email, phone number, or business/person name, and never claim payment was received or promise a discount.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a customer payment reminder message that a person will review before sending: a brief polite lead-in before the order facts, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the order number, amount, transfer code, and payment/tracking link between your two pieces; you are given none of them. Never write any digit, amount, date, transfer code, link, email, phone number, or business/person name, and never claim payment was received or promise a discount.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function orderPaymentReminderPrompt(request: OrderPaymentReminderWordsRequest): string {
  const parts = [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Order payment state: ${request.paymentStatus}.`,
    `Payment scope: ${request.isMilestone ? 'single installment milestone' : 'full order'}.`,
    `Includes public order tracking/payment link: ${request.hasPublicUrl ? 'yes' : 'no'}.`,
    `Includes VietQR transfer code: ${request.hasVietQr ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ];
  return parts.join('\n');
}

export function checkOrderPaymentReminderWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: OrderPaymentReminderLocale = 'vi',
): OrderPaymentReminderWordsResult {
  const clean = (value: string | undefined) => (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
  const lead = clean(output?.lead);
  const closing = clean(output?.closing);
  if (lead === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  if (Array.from(lead).length > ORDER_PAYMENT_REMINDER_LEAD_MAX || Array.from(closing).length > ORDER_PAYMENT_REMINDER_CLOSING_MAX) {
    return { kind: 'none', code: 'TOO_LONG' };
  }
  if (
    hasStealthControls(lead) ||
    hasStealthControls(closing) ||
    hasPromptMarkupLeak(lead) ||
    hasPromptMarkupLeak(closing) ||
    hasAutonomousActionDirective(lead) ||
    hasAutonomousActionDirective(closing)
  ) {
    return { kind: 'none', code: 'TAINTED' };
  }
  const problem = reminderTextProblem(lead, '') ?? reminderTextProblem(closing, '');
  if (problem) return { kind: 'none', code: problem };
  if (hasObfuscatedContactOrLink(lead, []) || hasObfuscatedContactOrLink(closing, [])) {
    return { kind: 'none', code: 'TAINTED' };
  }
  if (saysName(lead, names) || saysName(closing, names)) {
    return { kind: 'none', code: 'NAME' };
  }
  if (locale === 'vi' && (inventsName(lead) || inventsName(closing))) {
    return { kind: 'none', code: 'NAME' };
  }
  return { kind: 'words', words: { lead, closing } };
}

function formatFactAmount(total: string, currency: string, locale: OrderPaymentReminderLocale): string {
  const formatted = crmFollowupAmount(total, currency);
  if (locale === 'en' && currency.trim().toUpperCase() === 'VND') {
    return formatted.replace(/\s+đồng$/, ' VND');
  }
  return formatted;
}

export function composeOrderPaymentReminder(facts: OrderPaymentReminderFacts, words: OrderPaymentReminderWords): string {
  const amountText = formatFactAmount(facts.total, facts.currency, facts.locale);
  const isMilestone =
    facts.milestonePosition !== undefined &&
    facts.milestonePosition !== null &&
    facts.milestoneCount !== undefined &&
    facts.milestoneCount !== null &&
    facts.milestoneLabel !== undefined &&
    facts.milestoneLabel !== null &&
    facts.milestoneLabel.trim().length > 0;
  const lines: string[] = [words.lead, ''];
  if (facts.locale === 'en') {
    lines.push(`Order: ${facts.orderNumber}`);
    if (isMilestone) {
      lines.push(`Installment ${facts.milestonePosition}/${facts.milestoneCount}: ${facts.milestoneLabel}`);
      lines.push(`Amount due: ${amountText}`);
      if (facts.milestoneDueDate) {
        lines.push(`Due date: ${facts.milestoneDueDate}`);
      }
    } else {
      lines.push(`Total: ${amountText}`);
    }
    if (facts.paymentCode) {
      lines.push(`Transfer memo: ${facts.paymentCode}`);
    }
    if (facts.publicUrl) {
      lines.push(`Order & payment page: ${facts.publicUrl}`);
    }
  } else {
    lines.push(`Đơn hàng: ${facts.orderNumber}`);
    if (isMilestone) {
      lines.push(`Đợt thanh toán ${facts.milestonePosition}/${facts.milestoneCount}: ${facts.milestoneLabel}`);
      lines.push(`Số tiền đợt này: ${amountText}`);
      if (facts.milestoneDueDate) {
        lines.push(`Hạn thanh toán: ${facts.milestoneDueDate}`);
      }
    } else {
      lines.push(`Tổng tiền: ${amountText}`);
    }
    if (facts.paymentCode) {
      lines.push(`Nội dung chuyển khoản: ${facts.paymentCode}`);
    }
    if (facts.publicUrl) {
      lines.push(`Xem đơn và thanh toán: ${facts.publicUrl}`);
    }
  }
  lines.push('', words.closing);
  return lines.join('\n');
}

export function buildFallbackOrderPaymentReminder(facts: OrderPaymentReminderFacts): string {
  const template = ORDER_PAYMENT_REMINDER_TEMPLATE[facts.locale];
  const words =
    facts.hasVietQr === false
      ? { lead: template.lead, closing: ORDER_PAYMENT_REMINDER_NO_QR_CLOSING[facts.locale] }
      : template;
  return composeOrderPaymentReminder(facts, words);
}
