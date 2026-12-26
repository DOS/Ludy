// SPDX-License-Identifier: AGPL-3.0-only
// Dy's 1-to-1 birthday perk / consumable reorder message wording & Uy's monthly "Sinh nhật tháng N"
// Email / Zalo OA campaign wording (#12846, Wave I2):
// The model receives ZERO customer PII, ZERO product names, ZERO voucher codes, ZERO dates/numbers,
// and ZERO URLs - only closed flags/enums (locale, kind/channel, hasVoucher, hasCheckoutLink).
// Code validates every word strictly (no digits, links, stealth controls, prompt markup leaks, autonomous
// action directives, or invented/known names) and composes exact facts around them. Deterministic templates
// guarantee 100% AI-off parity when AI is off, kill-switched, capped, busy, refused, or fails.
import { inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type LifecycleWordingLocale = 'vi' | 'en';
export type LifecycleWordingKind = 'birthday' | 'reorder';
export type LifecycleCampaignChannel = 'email' | 'zalo_oa';

export interface LifecycleMessageWordsRequest {
  locale: LifecycleWordingLocale;
  kind: LifecycleWordingKind;
  hasVoucher: boolean;
  hasCheckoutLink: boolean;
}

export interface LifecycleMessageWords {
  lead: string;
  closing: string;
}

export type LifecycleMessageWordsResult =
  | { kind: 'words'; words: LifecycleMessageWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface LifecycleMessageFacts {
  locale: LifecycleWordingLocale;
  kind: LifecycleWordingKind;
  orgName: string;
  partyName: string;
  itemName: string | null;
  promoCode: string | null;
  checkoutPath: string | null;
}

export interface LifecycleBirthdayCampaignWordsRequest {
  locale: LifecycleWordingLocale;
  channel: LifecycleCampaignChannel;
  hasCheckoutLink: boolean;
}

export interface LifecycleBirthdayCampaignWords {
  subject: string;
  previewText: string;
  lead: string;
  closing: string;
  ctaLabel: string;
}

export type LifecycleBirthdayCampaignWordsResult =
  | { kind: 'words'; words: LifecycleBirthdayCampaignWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface LifecycleBirthdayCampaignFacts {
  locale: LifecycleWordingLocale;
  channel: LifecycleCampaignChannel;
  month: number;
  orgName: string;
  checkoutPath: string | null;
}

export const LIFECYCLE_MESSAGE_LEAD_MAX = 320;
export const LIFECYCLE_MESSAGE_CLOSING_MAX = 240;
export const LIFECYCLE_CAMPAIGN_SUBJECT_MAX = 120;
export const LIFECYCLE_CAMPAIGN_PREVIEW_MAX = 160;
export const LIFECYCLE_CAMPAIGN_LEAD_MAX = 420;
export const LIFECYCLE_CAMPAIGN_CLOSING_MAX = 260;
export const LIFECYCLE_CAMPAIGN_CTA_MAX = 60;

export const LIFECYCLE_MESSAGE_TEMPLATES: Readonly<
  Record<LifecycleWordingLocale, Readonly<Record<LifecycleWordingKind, LifecycleMessageWords>>>
> = {
  vi: {
    birthday: {
      lead: 'Chúc anh/chị một sinh nhật thật nhiều niềm vui, sức khỏe và thành công. Cửa hàng xin gửi tặng anh/chị một món quà nhỏ nhân dịp đặc biệt này.',
      closing: 'Chúc anh/chị có một ngày thật đáng nhớ. Nếu cần hỗ trợ đặt hàng hoặc tư vấn thêm, anh/chị cứ nhắn trực tiếp cho bên em nhé.',
    },
    reorder: {
      lead: 'Dạ em ghé hỏi thăm nhẹ vì sắp đến kỳ sử dụng tiếp theo của sản phẩm anh/chị từng đặt tại cửa hàng ạ.',
      closing: 'Nếu anh/chị cần bổ sung thêm để không bị gián đoạn khi dùng, anh/chị cứ nhắn em hỗ trợ giao nhanh nhé.',
    },
  },
  en: {
    birthday: {
      lead: 'Wishing you a wonderful birthday filled with joy and good health. We would love to share a small birthday perk to celebrate your special day.',
      closing: 'Have a memorable celebration. Reply anytime if we can help with your next order.',
    },
    reorder: {
      lead: 'Checking in with a friendly reminder that it may be time to restock the consumable item from your earlier order.',
      closing: 'Let us know anytime if you would like to reorder so you never run short.',
    },
  },
};

export const LIFECYCLE_BIRTHDAY_GREETING_TEMPLATES: Readonly<
  Record<LifecycleWordingLocale, LifecycleMessageWords>
> = {
  vi: {
    lead: 'Chúc anh/chị một sinh nhật thật nhiều niềm vui, sức khỏe và thành công. Cảm ơn anh/chị đã luôn đồng hành cùng cửa hàng trong thời gian qua.',
    closing: 'Chúc anh/chị có một ngày thật đáng nhớ. Nếu cần hỗ trợ hoặc tư vấn thêm, anh/chị cứ nhắn trực tiếp cho bên em nhé.',
  },
  en: {
    lead: 'Wishing you a wonderful birthday filled with joy and good health. Thank you for being with us.',
    closing: 'Have a memorable celebration. Reply anytime if there is anything we can help you with.',
  },
};

export const LIFECYCLE_CAMPAIGN_TEMPLATES: Readonly<
  Record<LifecycleWordingLocale, Readonly<Record<LifecycleCampaignChannel, LifecycleBirthdayCampaignWords>>>
> = {
  vi: {
    email: {
      subject: 'Chúc mừng sinh nhật và gửi tặng ưu đãi đặc biệt dành riêng cho anh/chị',
      previewText: 'Món quà sinh nhật nhỏ thay lời cảm ơn anh/chị đã luôn đồng hành',
      lead: 'Nhân dịp tháng sinh nhật của anh/chị, chúng tôi xin gửi lời chúc sức khỏe, niềm vui và dành tặng ưu đãi tri ân khi anh/chị đặt hàng trong tháng này.',
      closing: 'Anh/chị có thể nhấn vào liên kết bên dưới hoặc phản hồi trực tiếp để đội ngũ hỗ trợ nhanh nhất.',
      ctaLabel: 'Nhận quà sinh nhật',
    },
    zalo_oa: {
      subject: 'Chúc mừng sinh nhật anh/chị',
      previewText: 'Quà sinh nhật tri ân dành riêng cho khách hàng sinh nhật trong tháng',
      lead: 'Chúc mừng sinh nhật anh/chị! Nhân dịp đặc biệt trong tháng này, cửa hàng xin gửi tặng anh/chị ưu đãi sinh nhật tri ân cho đơn hàng tiếp theo.',
      closing: 'Anh/chị nhắn trực tiếp tại đây hoặc mở trang đặt hàng để nhận ưu đãi nhé.',
      ctaLabel: 'Đặt ngay với ưu đãi',
    },
  },
  en: {
    email: {
      subject: 'Happy Birthday with a special perk just for you',
      previewText: 'A small birthday gift to thank you for being with us',
      lead: 'Happy birthday month! To celebrate your special occasion, we would love to offer a birthday thank-you perk on your next order this month.',
      closing: 'Use the link below or reply directly anytime if you need help placing an order.',
      ctaLabel: 'Claim birthday perk',
    },
    zalo_oa: {
      subject: 'Happy Birthday from our team',
      previewText: 'Your birthday thank-you perk is ready this month',
      lead: 'Wishing you a very happy birthday month! Here is a small appreciation perk prepared for your next order with us.',
      closing: 'Reply here or open our order page anytime to redeem your perk.',
      ctaLabel: 'Redeem birthday perk',
    },
  },
};

export function lifecycleMessageInstructions(locale: LifecycleWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a 1-to-1 customer care message (birthday perk or consumable reorder reminder) that a person will review before sending: a brief warm lead-in before the order/voucher details, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, respectful, concise, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the customer name, product name, voucher code, and order link around your words; you are given none of them. Never write any digit, currency amount, percentage, discount promise, voucher code, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a 1-to-1 customer care message (birthday perk or consumable reorder reminder) that a person will review before sending: a brief warm lead-in before the order/voucher details, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, respectful, concise, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the customer name, product name, voucher code, and order link around your words; you are given none of them. Never write any digit, currency amount, percentage, discount promise, voucher code, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function lifecycleMessagePrompt(request: LifecycleMessageWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Care occasion: ${request.kind === 'birthday' ? (request.hasVoucher ? 'customer_birthday_perk' : 'customer_birthday_greeting_only') : 'consumable_reorder_reminder'}.`,
    `Personal single-use voucher included below: ${request.hasVoucher ? 'yes' : 'no'}.`,
    ...(request.kind === 'birthday' && !request.hasVoucher
      ? ['No gift, discount, or voucher is attached: write a warm birthday greeting only without promising any gift or perk.']
      : []),
    `Direct checkout link included below: ${request.hasCheckoutLink ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function lifecycleBirthdayCampaignInstructions(locale: LifecycleWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Uy, the marketing coworker of a small business. Write five short plain-text fields (subject, previewText, lead, closing, ctaLabel) for a monthly customer birthday campaign draft that a person will review and edit before sending.',
      'Write in English. Warm, festive yet concise, professional, no spammy punctuation, no markdown, no HTML, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the month number, shop name, and checkout link around your words; you are given none of them. Never write any digit, month number, currency amount, percentage, discount promise, voucher code, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Uy, the marketing coworker of a small business in Vietnam. Write five short plain-text fields (subject, previewText, lead, closing, ctaLabel) for a monthly customer birthday campaign draft that a person will review and edit before sending.',
    'Write in Vietnamese. Address recipients politely as "anh/chị". Warm, festive yet concise, professional, no spammy punctuation, no markdown, no HTML, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the month number, shop name, and checkout link around your words; you are given none of them. Never write any digit, month number, currency amount, percentage, discount promise, voucher code, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function lifecycleBirthdayCampaignPrompt(request: LifecycleBirthdayCampaignWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Delivery channel: ${request.channel === 'zalo_oa' ? 'Zalo OA broadcast draft (keep extra concise)' : 'Email campaign draft'}.`,
    `Direct checkout link included below: ${request.hasCheckoutLink ? 'yes' : 'no'}.`,
    'Write only subject, previewText, lead, closing, and ctaLabel.',
  ].join('\n');
}

function cleanLine(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
}

function checkPlainPiece(
  text: string,
  maxLen: number,
  names: readonly string[],
  locale: LifecycleWordingLocale,
): 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' | null {
  if (text === '') return 'EMPTY';
  if (Array.from(text).length > maxLen) return 'TOO_LONG';
  if (hasStealthControls(text) || hasPromptMarkupLeak(text) || hasAutonomousActionDirective(text)) {
    return 'TAINTED';
  }
  const problem = reminderTextProblem(text, '');
  if (problem) return problem;
  if (hasObfuscatedContactOrLink(text, [])) return 'TAINTED';
  if (saysName(text, names)) return 'NAME';
  if (locale === 'vi' && inventsName(text)) return 'NAME';
  return null;
}

export function checkLifecycleMessageWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: LifecycleWordingLocale = 'vi',
): LifecycleMessageWordsResult {
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(lead, LIFECYCLE_MESSAGE_LEAD_MAX, names, locale) ??
    checkPlainPiece(closing, LIFECYCLE_MESSAGE_CLOSING_MAX, names, locale);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { lead, closing } };
}

export function checkLifecycleBirthdayCampaignWords(
  names: readonly string[],
  output: { subject?: string; previewText?: string; lead?: string; closing?: string; ctaLabel?: string } | null,
  locale: LifecycleWordingLocale = 'vi',
): LifecycleBirthdayCampaignWordsResult {
  const subject = cleanLine(output?.subject);
  const previewText = cleanLine(output?.previewText);
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const ctaLabel = cleanLine(output?.ctaLabel);
  const problem =
    checkPlainPiece(subject, LIFECYCLE_CAMPAIGN_SUBJECT_MAX, names, locale) ??
    checkPlainPiece(previewText, LIFECYCLE_CAMPAIGN_PREVIEW_MAX, names, locale) ??
    checkPlainPiece(lead, LIFECYCLE_CAMPAIGN_LEAD_MAX, names, locale) ??
    checkPlainPiece(closing, LIFECYCLE_CAMPAIGN_CLOSING_MAX, names, locale) ??
    checkPlainPiece(ctaLabel, LIFECYCLE_CAMPAIGN_CTA_MAX, names, locale) ??
    (/[[\]]/.test(ctaLabel) ? 'TAINTED' : null);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { subject, previewText, lead, closing, ctaLabel } };
}

export function composeLifecycleMessage(
  facts: LifecycleMessageFacts,
  words: LifecycleMessageWords,
): { subject: string; body: string } {
  const { locale, kind, orgName, partyName, itemName, promoCode, checkoutPath } = facts;
  if (locale === 'en') {
    const subject =
      kind === 'birthday'
        ? `Happy Birthday from ${orgName}`
        : itemName
          ? `Time to restock ${itemName} - ${orgName}`
          : `Friendly reorder check-in - ${orgName}`;
    const blocks: string[] = [`Hi ${partyName},`, words.lead];
    if (kind === 'reorder' && itemName) {
      blocks.push(`Item due for reorder: ${itemName}`);
    }
    if (promoCode) {
      blocks.push(`Personal single-use voucher code: ${promoCode}`);
    }
    if (checkoutPath) {
      blocks.push(`Direct order link: ${checkoutPath}`);
    }
    blocks.push(words.closing, `Best regards,\n${orgName}`);
    return { subject: subject.slice(0, 160), body: blocks.join('\n\n') };
  }

  const subject =
    kind === 'birthday'
      ? promoCode
        ? `[${orgName}] Chúc mừng sinh nhật kèm ưu đãi dành riêng cho bạn`
        : `[${orgName}] Chúc mừng sinh nhật bạn`
      : itemName
        ? `[${orgName}] Nhắc mua lại ${itemName}`
        : `[${orgName}] Nhắc đến kỳ mua lại sản phẩm`;
  const blocks: string[] = [`Xin chào ${partyName},`, words.lead];
  if (kind === 'reorder' && itemName) {
    blocks.push(`Sản phẩm đến kỳ mua lại: ${itemName}`);
  }
  if (promoCode) {
    blocks.push(`Mã ưu đãi dùng 1 lần dành riêng cho bạn: ${promoCode}`);
  }
  if (checkoutPath) {
    blocks.push(`Đặt nhanh trực tiếp tại: ${checkoutPath}`);
  }
  blocks.push(words.closing, `Trân trọng,\n${orgName}`);
  return { subject: subject.slice(0, 160), body: blocks.join('\n\n') };
}

export function buildFallbackLifecycleMessage(facts: LifecycleMessageFacts): { subject: string; body: string } {
  const words =
    facts.kind === 'birthday' && !facts.promoCode
      ? LIFECYCLE_BIRTHDAY_GREETING_TEMPLATES[facts.locale]
      : LIFECYCLE_MESSAGE_TEMPLATES[facts.locale][facts.kind];
  return composeLifecycleMessage(facts, words);
}

export function composeLifecycleBirthdayCampaign(
  facts: LifecycleBirthdayCampaignFacts,
  words: LifecycleBirthdayCampaignWords,
): { title: string; subject: string; previewText: string; bodyMarkdown: string; ctaLabel: string } {
  const { locale, month, orgName, checkoutPath } = facts;
  if (locale === 'en') {
    const title = `Birthday Month ${month}`;
    const subject = `[${orgName}] ${words.subject} (Month ${month})`;
    const blocks: string[] = [
      `## Happy Birthday - Month ${month}`,
      words.lead,
      ...(checkoutPath ? [`Order directly here: [${words.ctaLabel}](${checkoutPath})`] : []),
      words.closing,
      `Warm regards,\n${orgName}`,
    ];
    return {
      title,
      subject: subject.slice(0, 160),
      previewText: words.previewText,
      bodyMarkdown: blocks.join('\n\n'),
      ctaLabel: words.ctaLabel,
    };
  }

  const title = `Sinh nhật tháng ${month}`;
  const subject = `[${orgName}] Sinh nhật tháng ${month}: ${words.subject}`;
  const blocks: string[] = [
    `## Chúc mừng sinh nhật tháng ${month}`,
    words.lead,
    ...(checkoutPath ? [`Đặt nhanh trực tiếp tại: [${words.ctaLabel}](${checkoutPath})`] : []),
    words.closing,
    `Trân trọng,\n${orgName}`,
  ];
  return {
    title,
    subject: subject.slice(0, 160),
    previewText: words.previewText,
    bodyMarkdown: blocks.join('\n\n'),
    ctaLabel: words.ctaLabel,
  };
}

export function buildFallbackLifecycleBirthdayCampaign(
  facts: LifecycleBirthdayCampaignFacts,
): { title: string; subject: string; previewText: string; bodyMarkdown: string; ctaLabel: string } {
  const words = LIFECYCLE_CAMPAIGN_TEMPLATES[facts.locale][facts.channel];
  return composeLifecycleBirthdayCampaign(facts, words);
}
