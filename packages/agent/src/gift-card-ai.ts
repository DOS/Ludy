// SPDX-License-Identifier: AGPL-3.0-only
// Dy's gift card / store credit expiry reminder wording and Uy's seasonal Vietnamese gift-card promo copy
// (#12629, Wave H3):
// - Both model calls receive ONLY closed enums/flags (zero customer PII, zero gift card codes, zero balances,
//   zero amounts, zero dates, zero org/customer names, zero URLs).
// - Code strictly validates every returned piece (rejecting digits, links, stealth controls, prompt markup leaks,
//   autonomous directives, obfuscated contacts/links, and known/invented names) and composes exact code, VND
//   balance/denominations, expiry date, and org name around them.
// - Deterministic templates guarantee 100% AI-off parity when AI is off, kill-switched, capped, busy, refused, or fails.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type GiftCardAiLocale = 'vi' | 'en';
export type GiftCardAiKind = 'gift_card' | 'store_credit';
export type GiftCardAiPromoOccasion = 'tet' | 'womens_day_8_3' | 'vn_womens_day_20_10' | 'birthday' | 'general';

export interface GiftCardExpiryWordsRequest {
  locale: GiftCardAiLocale;
  kind: GiftCardAiKind;
  hasExpiryDate: boolean;
}

export interface GiftCardExpiryWords {
  lead: string;
  closing: string;
}

export type GiftCardExpiryWordsResult =
  | { kind: 'words'; words: GiftCardExpiryWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface GiftCardExpiryFacts {
  locale: GiftCardAiLocale;
  kind: GiftCardAiKind;
  code: string;
  balanceAmount: string;
  currency: string;
  expiresOnLabel: string | null;
  orgName: string;
}

export interface GiftCardPromoWordsRequest {
  locale: GiftCardAiLocale;
  occasion: GiftCardAiPromoOccasion;
  hasPresetAmounts: boolean;
}

export interface GiftCardPromoWords {
  headline: string;
  bodyLead: string;
  cta: string;
}

export type GiftCardPromoWordsResult =
  | { kind: 'words'; words: GiftCardPromoWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface GiftCardPromoFacts {
  locale: GiftCardAiLocale;
  occasion: GiftCardAiPromoOccasion;
  amountsVnd: readonly string[];
  orgName: string;
}

export const GIFT_CARD_EXPIRY_LEAD_MAX = 320;
export const GIFT_CARD_EXPIRY_CLOSING_MAX = 220;
export const GIFT_CARD_PROMO_HEADLINE_MAX = 140;
export const GIFT_CARD_PROMO_BODY_LEAD_MAX = 420;
export const GIFT_CARD_PROMO_CTA_MAX = 160;

export const GIFT_CARD_EXPIRY_TEMPLATES: Readonly<
  Record<GiftCardAiLocale, Readonly<Record<GiftCardAiKind, GiftCardExpiryWords>>>
> = {
  vi: {
    gift_card: {
      lead: 'Dạ em xin nhắc nhẹ anh/chị về số dư thẻ quà tặng vẫn đang sẵn sàng sử dụng tại cửa hàng ạ.',
      closing: 'Anh/chị chỉ cần đưa mã thẻ khi đặt đơn hoặc phản hồi email này để bên em hỗ trợ áp dụng nhanh nhé. Cảm ơn anh/chị nhiều ạ.',
    },
    store_credit: {
      lead: 'Dạ em xin gửi thông tin cập nhật về số dư ví trả trước hiện có của anh/chị tại cửa hàng ạ.',
      closing: 'Anh/chị có thể dùng số dư này để khấu trừ trực tiếp cho đơn hàng tiếp theo hoặc phản hồi email này nếu cần hỗ trợ nhé.',
    },
  },
  en: {
    gift_card: {
      lead: 'Here is a friendly reminder that you still have available balance on your digital gift card.',
      closing: 'Simply share your card code on your next order or reply to this email and our team will gladly apply it for you.',
    },
    store_credit: {
      lead: 'Here is a quick reminder about your available prepaid store credit balance with us.',
      closing: 'You can apply this balance directly to your next order or reply to this email anytime for assistance.',
    },
  },
};

export const GIFT_CARD_PROMO_TEMPLATES: Readonly<
  Record<GiftCardAiLocale, Readonly<Record<GiftCardAiPromoOccasion, GiftCardPromoWords>>>
> = {
  vi: {
    tet: {
      headline: 'Quà Tết tinh tế và thiết thực với thẻ quà tặng điện tử',
      bodyLead: 'Dịp Tết đến xuân về, trao tặng người thân, bạn bè hoặc đối tác một chiếc thẻ quà tặng điện tử tiện lợi để họ tự chọn đúng sản phẩm và dịch vụ yêu thích.',
      cta: 'Nhắn tin ngay để đặt thẻ quà tặng điện tử kèm lời chúc riêng của bạn.',
    },
    womens_day_8_3: {
      headline: 'Món quà dịu dàng ngày Quốc tế Phụ nữ với thẻ quà tặng điện tử',
      bodyLead: 'Chào mừng ngày Quốc tế Phụ nữ, gửi trao yêu thương thật tinh tế với thẻ quà tặng điện tử sử dụng linh hoạt nhiều lần cho mọi sản phẩm và dịch vụ tại cửa hàng.',
      cta: 'Nhắn tin cho cửa hàng để nhận mã thẻ quà tặng chỉ trong vài phút.',
    },
    vn_womens_day_20_10: {
      headline: 'Trao gửi yêu thương ngày Phụ nữ Việt Nam cùng thẻ quà tặng điện tử',
      bodyLead: 'Nhân dịp ngày Phụ nữ Việt Nam, chọn ngay thẻ quà tặng điện tử gọn nhẹ, sang trọng để người nhận thoải mái lựa chọn món quà ưng ý nhất.',
      cta: 'Liên hệ ngay để đặt thẻ quà tặng điện tử nhanh chóng hôm nay.',
    },
    birthday: {
      headline: 'Quà sinh nhật ý nghĩa và linh hoạt với thẻ quà tặng điện tử',
      bodyLead: 'Không cần băn khoăn chọn quà sinh nhật nữa. Thẻ quà tặng điện tử giúp người nhận tự do trải nghiệm sản phẩm và dịch vụ yêu thích bất cứ khi nào thuận tiện.',
      cta: 'Nhắn tin ngay để phát hành thẻ quà tặng sinh nhật kèm lời nhắn riêng.',
    },
    general: {
      headline: 'Thẻ quà tặng điện tử linh hoạt, gửi trao dễ dàng mỗi ngày',
      bodyLead: 'Thẻ quà tặng điện tử là lựa chọn tinh tế cho mọi dịp tri ân, cảm ơn hay tặng người thân. Người nhận có thể kiểm tra số dư trực tuyến và sử dụng nhiều lần cho đến khi hết hạn mức.',
      cta: 'Nhắn tin ngay cho cửa hàng để đặt thẻ quà tặng điện tử hôm nay.',
    },
  },
  en: {
    tet: {
      headline: 'Thoughtful Lunar New Year gifting with digital gift cards',
      bodyLead: 'Celebrate the festive season by sharing a digital gift card so family, friends, or partners can pick exactly what they love.',
      cta: 'Message us today to issue a digital gift card with your personal note.',
    },
    womens_day_8_3: {
      headline: 'Celebrate International Womens Day with a digital gift card',
      bodyLead: 'Mark International Womens Day with a flexible digital gift card that lets her choose her favorite products and services anytime.',
      cta: 'Reach out now to get a ready-to-share digital gift card in minutes.',
    },
    vn_womens_day_20_10: {
      headline: 'A thoughtful Vietnamese Womens Day gift with digital gift cards',
      bodyLead: 'Share appreciation this Vietnamese Womens Day with a convenient digital gift card redeemable across multiple visits.',
      cta: 'Send us a message to issue a personalized digital gift card today.',
    },
    birthday: {
      headline: 'Easy and memorable birthday gifting with digital gift cards',
      bodyLead: 'Give them the joy of choosing their favorite treat with a digital gift card that works smoothly across orders.',
      cta: 'Message us to prepare a birthday digital gift card right away.',
    },
    general: {
      headline: 'Flexible digital gift cards for every occasion',
      bodyLead: 'Share a thoughtful digital gift card that recipients can check online and redeem smoothly across single or multiple orders.',
      cta: 'Contact us today to issue a digital gift card in minutes.',
    },
  },
};

export function giftCardExpiryInstructions(locale: GiftCardAiLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a gift card or prepaid store credit expiry reminder email that a person will review before sending: a brief polite lead-in before the card facts, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the card code, exact remaining balance, and expiry date between your two pieces; you are given none of them. Never write any digit, currency amount, code, date, link, email, phone number, or business/person name, and never promise a discount or extension.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a gift card or prepaid store credit expiry reminder email that a person will review before sending: a brief polite lead-in before the card facts, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the card code, exact remaining balance, and expiry date between your two pieces; you are given none of them. Never write any digit, currency amount, code, date, link, email, phone number, or business/person name, and never promise a discount or extension.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function giftCardExpiryPrompt(request: GiftCardExpiryWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Card type: ${request.kind === 'store_credit' ? 'prepaid store credit wallet' : 'digital gift card'}.`,
    `Has expiry date: ${request.hasExpiryDate ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function giftCardPromoInstructions(locale: GiftCardAiLocale): string {
  if (locale === 'en') {
    return [
      'You are Uy, the marketing coworker of a small business. Write three short plain-text fields (headline, bodyLead, cta) for a seasonal digital gift card promotion post that a person will review before publishing.',
      'Write in English. Warm, natural, concise, no hype, no markdown, no hashtags, no bullet lists, no emoji, no signature.',
      'The system appends the preset denominations and business name; you are given none of them. Never write any digit (spell out holiday names in words without numbers), currency amount, percentage, discount promise, promo code, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Uy, the marketing coworker of a small business in Vietnam. Write three short plain-text fields (headline, bodyLead, cta) for a seasonal digital gift card promotion post that a person will review before publishing.',
    'Write in Vietnamese. Warm, natural, concise, no hype, no markdown, no hashtags, no bullet lists, no emoji, no signature.',
    'The system appends the preset VND denominations and business name; you are given none of them. Never write any digit (write "Quốc tế Phụ nữ" or "Phụ nữ Việt Nam" in words, never numbers), currency amount, percentage, discount promise, promo code, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function giftCardPromoPrompt(request: GiftCardPromoWordsRequest): string {
  const occasionLabel =
    request.occasion === 'tet'
      ? 'Lunar New Year (Tet)'
      : request.occasion === 'womens_day_8_3'
        ? 'International Womens Day'
        : request.occasion === 'vn_womens_day_20_10'
          ? 'Vietnamese Womens Day'
          : request.occasion === 'birthday'
            ? 'Birthday gifting'
            : 'Evergreen gifting';
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Occasion: ${occasionLabel}.`,
    `Preset denominations will be appended by the system: ${request.hasPresetAmounts ? 'yes' : 'no'}.`,
    'Write only headline, bodyLead, and cta without any digits.',
  ].join('\n');
}

function cleanLine(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
}

function checkPlainPiece(
  text: string,
  maxLen: number,
  names: readonly string[],
  locale: GiftCardAiLocale,
  forbidInventedNames: boolean,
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
  if (forbidInventedNames && locale === 'vi' && inventsName(text)) return 'NAME';
  return null;
}

export function checkGiftCardExpiryWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: GiftCardAiLocale = 'vi',
): GiftCardExpiryWordsResult {
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(lead, GIFT_CARD_EXPIRY_LEAD_MAX, names, locale, true) ??
    checkPlainPiece(closing, GIFT_CARD_EXPIRY_CLOSING_MAX, names, locale, true);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { lead, closing } };
}

export function checkGiftCardPromoWords(
  names: readonly string[],
  output: { headline?: string; bodyLead?: string; cta?: string } | null,
  locale: GiftCardAiLocale = 'vi',
): GiftCardPromoWordsResult {
  const headline = cleanLine(output?.headline);
  const bodyLead = cleanLine(output?.bodyLead);
  const cta = cleanLine(output?.cta);
  const problem =
    checkPlainPiece(headline, GIFT_CARD_PROMO_HEADLINE_MAX, names, locale, false) ??
    checkPlainPiece(bodyLead, GIFT_CARD_PROMO_BODY_LEAD_MAX, names, locale, false) ??
    checkPlainPiece(cta, GIFT_CARD_PROMO_CTA_MAX, names, locale, false);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { headline, bodyLead, cta } };
}

function formatGiftCardMoney(amount: string, currency: string, locale: GiftCardAiLocale): string {
  const formatted = crmFollowupAmount(amount, currency);
  if (locale === 'en' && currency.trim().toUpperCase() === 'VND') {
    return formatted.replace(/\s+đồng$/, ' VND');
  }
  return formatted;
}

export function composeGiftCardExpiry(
  facts: GiftCardExpiryFacts,
  words: GiftCardExpiryWords,
): { subject: string; body: string } {
  const balanceText = formatGiftCardMoney(facts.balanceAmount, facts.currency, facts.locale);
  if (facts.locale === 'en') {
    const label = facts.kind === 'store_credit' ? 'Prepaid store credit' : 'Gift card';
    const subject = `${label} reminder: ${facts.code} (${balanceText} left)`.slice(0, 200);
    const lines = [
      words.lead,
      '',
      `${label} code: ${facts.code}`,
      `Remaining balance: ${balanceText}`,
      ...(facts.expiresOnLabel ? [`Expiry date: ${facts.expiresOnLabel}`] : ['Expiry date: No expiry']),
      '',
      words.closing,
      '',
      facts.orgName,
    ];
    return { subject, body: lines.join('\n') };
  }
  const label = facts.kind === 'store_credit' ? 'Ví trả trước' : 'Thẻ quà tặng';
  const subject = `Nhắc sử dụng ${label} ${facts.code} (còn ${balanceText})`.slice(0, 200);
  const lines = [
    words.lead,
    '',
    `Mã ${label.toLowerCase()}: ${facts.code}`,
    `Số dư hiện tại: ${balanceText}`,
    ...(facts.expiresOnLabel ? [`Hạn sử dụng: ${facts.expiresOnLabel}`] : ['Hạn sử dụng: Không giới hạn']),
    '',
    words.closing,
    '',
    facts.orgName,
  ];
  return { subject, body: lines.join('\n') };
}

export function buildFallbackGiftCardExpiry(facts: GiftCardExpiryFacts): { subject: string; body: string } {
  return composeGiftCardExpiry(facts, GIFT_CARD_EXPIRY_TEMPLATES[facts.locale][facts.kind]);
}

export function composeGiftCardPromo(
  facts: GiftCardPromoFacts,
  words: GiftCardPromoWords,
): { headline: string; socialPost: string; cta: string } {
  const presets = facts.amountsVnd.length > 0 ? facts.amountsVnd : ['500000', '1000000', '2000000'];
  const formattedAmounts = presets.map((a) => formatGiftCardMoney(a, 'VND', facts.locale)).join(' / ');
  const denomLine =
    facts.locale === 'en'
      ? `Available denominations at ${facts.orgName}: ${formattedAmounts}`
      : `Mệnh giá sẵn có tại ${facts.orgName}: ${formattedAmounts}`;
  const socialPost = [words.headline, '', words.bodyLead, '', denomLine, '', words.cta].join('\n');
  return {
    headline: words.headline,
    socialPost,
    cta: words.cta,
  };
}

export function buildFallbackGiftCardPromo(
  facts: GiftCardPromoFacts,
): { headline: string; socialPost: string; cta: string } {
  return composeGiftCardPromo(facts, GIFT_CARD_PROMO_TEMPLATES[facts.locale][facts.occasion]);
}
