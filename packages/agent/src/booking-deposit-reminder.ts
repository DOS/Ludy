// SPDX-License-Identifier: AGPL-3.0-only
// Dy's booking deposit reminder wording (#12388, Wave F2):
// The model writes ONLY a brief polite lead-in and closing in Vietnamese or English, told zero booking facts
// (no event title, no amount, no transfer code, no bank note, no expiry time, no link, no customer or org name).
// Code validates the words strictly (no digits, links, stealth controls, markup leaks, autonomous directives,
// or invented names) and composes the exact booking title, formatted VND deposit amount, VietQR transfer code,
// and deposit hold deadline around them. Falls back deterministically to fixed templates when AI is off, capped,
// busy, or refused so 100% AI-off parity is guaranteed.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type BookingDepositReminderLocale = 'vi' | 'en';

export interface BookingDepositReminderWordsRequest {
  locale: BookingDepositReminderLocale;
  hasVietQr: boolean;
}

export interface BookingDepositReminderWords {
  lead: string;
  closing: string;
}

export type BookingDepositReminderWordsResult =
  | { kind: 'words'; words: BookingDepositReminderWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface BookingDepositReminderFacts {
  locale: BookingDepositReminderLocale;
  bookingTitle: string;
  depositAmount: string;
  depositCurrency: 'VND';
  paymentCode: string;
  expiresAtLabel: string;
  hasVietQr: boolean;
  orgName: string;
}

export const BOOKING_DEPOSIT_REMINDER_LEAD_MAX = 320;
export const BOOKING_DEPOSIT_REMINDER_CLOSING_MAX = 220;

export const BOOKING_DEPOSIT_REMINDER_TEMPLATE: Readonly<Record<BookingDepositReminderLocale, BookingDepositReminderWords>> = {
  vi: {
    lead: 'Dạ em gửi anh/chị thông tin đặt cọc giữ chỗ cho lịch hẹn sắp tới ạ.',
    closing: 'Anh/chị vui lòng chuyển khoản đúng nội dung hoặc quét mã VietQR trước thời hạn giữ chỗ để bên em xác nhận lịch hẹn nhé. Cảm ơn anh/chị nhiều ạ.',
  },
  en: {
    lead: 'Here are the deposit details to hold your upcoming booking slot.',
    closing: 'Please transfer using the exact memo or scan the VietQR code before the hold deadline so we can confirm your booking. Thank you.',
  },
};

export const BOOKING_DEPOSIT_REMINDER_NO_QR_CLOSING: Readonly<Record<BookingDepositReminderLocale, string>> = {
  vi: 'Anh/chị vui lòng chuyển khoản đúng nội dung theo hướng dẫn trước thời hạn giữ chỗ để bên em xác nhận lịch hẹn nhé. Cảm ơn anh/chị nhiều ạ.',
  en: 'Please complete the transfer using the exact memo before the hold deadline so we can confirm your booking. Thank you.',
};

export function bookingDepositReminderInstructions(locale: BookingDepositReminderLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a booking deposit reminder message that a person will review before sending: a brief polite lead-in before the booking deposit facts, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the booking title, deposit amount, transfer memo code, and hold deadline between your two pieces; you are given none of them. Never write any digit, amount, date, time, transfer code, link, email, phone number, or business/person name, and never claim payment was received or promise a discount.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a booking deposit reminder message that a person will review before sending: a brief polite lead-in before the booking deposit facts, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the booking title, deposit amount, transfer memo code, and hold deadline between your two pieces; you are given none of them. Never write any digit, amount, date, time, transfer code, link, email, phone number, or business/person name, and never claim payment was received or promise a discount.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function bookingDepositReminderPrompt(request: BookingDepositReminderWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Includes VietQR transfer instructions: ${request.hasVietQr ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function checkBookingDepositReminderWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: BookingDepositReminderLocale = 'vi',
): BookingDepositReminderWordsResult {
  const clean = (value: string | undefined) => (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
  const lead = clean(output?.lead);
  const closing = clean(output?.closing);
  if (lead === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  if (
    Array.from(lead).length > BOOKING_DEPOSIT_REMINDER_LEAD_MAX ||
    Array.from(closing).length > BOOKING_DEPOSIT_REMINDER_CLOSING_MAX
  ) {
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

function formatDepositFactAmount(amount: string, currency: 'VND', locale: BookingDepositReminderLocale): string {
  if (locale === 'en') {
    const integerPart = amount.trim().split('.')[0]?.replace(/[^0-9]/g, '') ?? '';
    const grouped = integerPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return grouped ? `${grouped} ${currency}` : `${amount} ${currency}`;
  }
  return crmFollowupAmount(amount, currency);
}

export function composeBookingDepositReminder(
  facts: BookingDepositReminderFacts,
  words: BookingDepositReminderWords,
): string {
  const amountText = formatDepositFactAmount(facts.depositAmount, facts.depositCurrency, facts.locale);
  const lines: string[] = [words.lead, ''];
  if (facts.locale === 'en') {
    lines.push(`Booking: ${facts.bookingTitle}`);
    lines.push(`Deposit amount: ${amountText}`);
    lines.push(`Transfer memo: ${facts.paymentCode}`);
    lines.push(`Hold expires: ${facts.expiresAtLabel}`);
  } else {
    lines.push(`Lịch hẹn: ${facts.bookingTitle}`);
    lines.push(`Tiền đặt cọc: ${amountText}`);
    lines.push(`Nội dung chuyển khoản: ${facts.paymentCode}`);
    lines.push(`Hạn giữ chỗ: ${facts.expiresAtLabel}`);
  }
  lines.push('', words.closing);
  return lines.join('\n');
}

export function buildFallbackBookingDepositReminder(facts: BookingDepositReminderFacts): string {
  const template = BOOKING_DEPOSIT_REMINDER_TEMPLATE[facts.locale];
  const words = facts.hasVietQr
    ? template
    : { lead: template.lead, closing: BOOKING_DEPOSIT_REMINDER_NO_QR_CLOSING[facts.locale] };
  return composeBookingDepositReminder(facts, words);
}
