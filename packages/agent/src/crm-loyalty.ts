// SPDX-License-Identifier: AGPL-3.0-only
// Dy's loyalty recognition message wording & Uy's VIP retention email campaign wording (#12391, Wave F5):
// The model receives ZERO customer PII, ZERO amounts, ZERO tier names, ZERO contact details, and ZERO URLs -
// only closed flags/enums (locale, message kind, hasNextTier, hasMinLtv, isRepeatBuyer).
// Code validates every word strictly (no digits, links, stealth controls, prompt markup leaks, autonomous
// action directives, or invented/known names) and composes exact tier facts around them. Deterministic templates
// guarantee 100% AI-off parity when AI is off, kill-switched, capped, busy, refused, or fails.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type LoyaltyWordingLocale = 'vi' | 'en';
export type LoyaltyWordingKind = 'tier_upgrade' | 'near_tier' | 'vip_thanks';

export interface LoyaltyMessageWordsRequest {
  locale: LoyaltyWordingLocale;
  kind: LoyaltyWordingKind;
  hasNextTier: boolean;
}

export interface LoyaltyMessageWords {
  lead: string;
  closing: string;
}

export type LoyaltyMessageWordsResult =
  | { kind: 'words'; words: LoyaltyMessageWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface LoyaltyMessageFacts {
  locale: LoyaltyWordingLocale;
  kind: LoyaltyWordingKind;
  tierName: string;
  nextTierName: string | null;
  amountToNextTier: string | null;
  ltvTotal: string;
  orderCount: number;
  currency: string;
  sellerName: string;
}

export interface LoyaltyCampaignWordsRequest {
  locale: LoyaltyWordingLocale;
  hasMinLtv: boolean;
  repeatBuyer: boolean | null;
}

export interface LoyaltyCampaignWords {
  subject: string;
  preheader: string;
  lead: string;
  closing: string;
}

export type LoyaltyCampaignWordsResult =
  | { kind: 'words'; words: LoyaltyCampaignWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface LoyaltyCampaignFacts {
  locale: LoyaltyWordingLocale;
  tierLabels: readonly string[];
  minLtv: string | null;
  repeatBuyer: boolean | null;
  matchMode?: 'all' | 'any';
  currency: string;
  sellerName: string;
}

export const LOYALTY_MESSAGE_LEAD_MAX = 320;
export const LOYALTY_MESSAGE_CLOSING_MAX = 240;
export const LOYALTY_CAMPAIGN_SUBJECT_MAX = 120;
export const LOYALTY_CAMPAIGN_PREHEADER_MAX = 160;
export const LOYALTY_CAMPAIGN_LEAD_MAX = 420;
export const LOYALTY_CAMPAIGN_CLOSING_MAX = 260;

export const LOYALTY_MESSAGE_TEMPLATES: Readonly<
  Record<LoyaltyWordingLocale, Readonly<Record<LoyaltyWordingKind, LoyaltyMessageWords>>>
> = {
  vi: {
    tier_upgrade: {
      lead: 'Dạ em xin chúc mừng anh/chị vừa đạt hạng khách hàng thân thiết mới tại cửa hàng ạ.',
      closing: 'Cảm ơn anh/chị đã luôn tin tưởng và đồng hành. Nếu cần hỗ trợ ưu tiên cho đơn hàng tiếp theo, anh/chị cứ nhắn em ngay nhé.',
    },
    near_tier: {
      lead: 'Dạ em cảm ơn anh/chị đã luôn ủng hộ cửa hàng trong thời gian qua. Anh/chị đã rất gần mốc thăng hạng tiếp theo rồi ạ.',
      closing: 'Nếu anh/chị đang cần đặt thêm sản phẩm hoặc dịch vụ, anh/chị cứ nhắn em để em hỗ trợ nhanh nhé.',
    },
    vip_thanks: {
      lead: 'Dạ em gửi lời cảm ơn chân thành tới anh/chị vì đã luôn tin tưởng và đồng hành cùng cửa hàng ạ.',
      closing: 'Bất cứ khi nào anh/chị cần tư vấn hoặc hỗ trợ ưu tiên, anh/chị cứ nhắn trực tiếp cho em nhé.',
    },
  },
  en: {
    tier_upgrade: {
      lead: 'Congratulations on reaching a new customer loyalty tier with us.',
      closing: 'Thank you for your continued trust. Whenever you need priority support on your next order, just reply to us anytime.',
    },
    near_tier: {
      lead: 'Thank you for being a valued repeat customer. You are very close to unlocking the next loyalty tier.',
      closing: 'Please let us know whenever you would like help with your next order or any questions.',
    },
    vip_thanks: {
      lead: 'Thank you sincerely for your ongoing loyalty and support as one of our valued customers.',
      closing: 'Please reach out anytime you need priority assistance or recommendations for your next order.',
    },
  },
};

export const LOYALTY_CAMPAIGN_TEMPLATES: Readonly<Record<LoyaltyWordingLocale, LoyaltyCampaignWords>> = {
  vi: {
    subject: 'Lời cảm ơn đặc biệt dành riêng cho khách hàng thân thiết',
    preheader: 'Tri ân sự đồng hành và hỗ trợ ưu tiên dành cho anh/chị',
    lead: 'Cảm ơn anh/chị đã luôn tin tưởng, ủng hộ và đồng hành cùng chúng tôi trong suốt thời gian qua. Chúng tôi trân trọng dành riêng quyền lợi chăm sóc ưu tiên cho nhóm khách hàng thân thiết.',
    closing: 'Anh/chị có thể phản hồi trực tiếp email này bất cứ khi nào cần tư vấn hoặc đặt hàng ưu tiên. Trân trọng cảm ơn anh/chị.',
  },
  en: {
    subject: 'A special thank-you for our loyal customers',
    preheader: 'Appreciation and priority care reserved for our repeat customers',
    lead: 'Thank you for your continued trust and support. We truly appreciate having you as part of our loyal customer community and want to make sure you always receive priority care.',
    closing: 'Reply directly to this email anytime you need priority support or guidance on your next order. Warm regards.',
  },
};

export function loyaltyMessageInstructions(locale: LoyaltyWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a customer loyalty recognition message that a person will review before sending: a brief warm lead-in before the loyalty status facts, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, respectful, concise, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the tier name, next tier name, and remaining spend between your two pieces; you are given none of them. Never write any digit, currency amount, percentage, discount promise, promo code, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a customer loyalty recognition message that a person will review before sending: a brief warm lead-in before the loyalty status facts, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, respectful, concise, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the tier name, next tier name, and remaining spend between your two pieces; you are given none of them. Never write any digit, currency amount, percentage, discount promise, promo code, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function loyaltyMessagePrompt(request: LoyaltyMessageWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Recognition occasion: ${request.kind}.`,
    `Customer has a higher tier available to unlock: ${request.hasNextTier ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function loyaltyCampaignInstructions(locale: LoyaltyWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Uy, the marketing coworker of a small business. Write four short plain-text fields (subject, preheader, lead, closing) for a VIP / repeat-buyer appreciation email draft that a person will review and edit before sending.',
      'Write in English. Warm, appreciative, concise, professional, no spammy punctuation, no markdown, no HTML, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the targeted loyalty tier summary between lead and closing; you are given no amounts, customer names, or tier labels. Never write any digit, currency amount, percentage, discount promise, promo code, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Uy, the marketing coworker of a small business in Vietnam. Write four short plain-text fields (subject, preheader, lead, closing) for a VIP / repeat-buyer appreciation email draft that a person will review and edit before sending.',
    'Write in Vietnamese. Address recipients politely as "anh/chị". Warm, appreciative, concise, professional, no spammy punctuation, no markdown, no HTML, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the targeted loyalty tier summary between lead and closing; you are given no amounts, customer names, or tier labels. Never write any digit, currency amount, percentage, discount promise, promo code, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function loyaltyCampaignPrompt(request: LoyaltyCampaignWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Segment filters by minimum lifetime value: ${request.hasMinLtv ? 'yes' : 'no'}.`,
    `Segment focus on repeat buyers: ${request.repeatBuyer === true ? 'yes' : request.repeatBuyer === false ? 'new_buyers' : 'mixed'}.`,
    'Write only subject, preheader, lead, and closing.',
  ].join('\n');
}

function cleanLine(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
}

function checkPlainPiece(
  text: string,
  maxLen: number,
  names: readonly string[],
  locale: LoyaltyWordingLocale,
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

export function checkLoyaltyMessageWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: LoyaltyWordingLocale = 'vi',
): LoyaltyMessageWordsResult {
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(lead, LOYALTY_MESSAGE_LEAD_MAX, names, locale) ??
    checkPlainPiece(closing, LOYALTY_MESSAGE_CLOSING_MAX, names, locale);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { lead, closing } };
}

export function checkLoyaltyCampaignWords(
  names: readonly string[],
  output: { subject?: string; preheader?: string; lead?: string; closing?: string } | null,
  locale: LoyaltyWordingLocale = 'vi',
): LoyaltyCampaignWordsResult {
  const subject = cleanLine(output?.subject);
  const preheader = cleanLine(output?.preheader);
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(subject, LOYALTY_CAMPAIGN_SUBJECT_MAX, names, locale) ??
    checkPlainPiece(preheader, LOYALTY_CAMPAIGN_PREHEADER_MAX, names, locale) ??
    checkPlainPiece(lead, LOYALTY_CAMPAIGN_LEAD_MAX, names, locale) ??
    checkPlainPiece(closing, LOYALTY_CAMPAIGN_CLOSING_MAX, names, locale);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { subject, preheader, lead, closing } };
}

function formatLoyaltyAmount(amount: string, currency: string, locale: LoyaltyWordingLocale): string {
  const formatted = crmFollowupAmount(amount, currency);
  if (locale === 'en' && currency.trim().toUpperCase() === 'VND') {
    return formatted.replace(/\s+đồng$/, ' VND');
  }
  return formatted;
}

function isPositiveDecimalString(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !/^0+(?:\.0+)?$/.test(trimmed);
}

export function composeLoyaltyMessage(facts: LoyaltyMessageFacts, words: LoyaltyMessageWords): string {
  const lines: string[] = [words.lead, ''];
  const positiveGap = isPositiveDecimalString(facts.amountToNextTier) ? facts.amountToNextTier : null;
  if (facts.locale === 'en') {
    lines.push(`Current tier: ${facts.tierName}`);
    lines.push(
      `Total spend: ${formatLoyaltyAmount(facts.ltvTotal, facts.currency, 'en')} (${facts.orderCount} ${facts.orderCount === 1 ? 'order' : 'orders'})`,
    );
    if (facts.nextTierName && positiveGap) {
      lines.push(
        `${formatLoyaltyAmount(positiveGap, facts.currency, 'en')} more to unlock ${facts.nextTierName}`,
      );
    }
  } else {
    lines.push(`Hạng hiện tại: ${facts.tierName}`);
    lines.push(`Tổng chi tiêu: ${formatLoyaltyAmount(facts.ltvTotal, facts.currency, 'vi')} (${facts.orderCount} đơn)`);
    if (facts.nextTierName && positiveGap) {
      lines.push(
        `Còn thiếu ${formatLoyaltyAmount(positiveGap, facts.currency, 'vi')} để lên hạng ${facts.nextTierName}`,
      );
    }
  }
  lines.push('', words.closing);
  return lines.join('\n');
}

export function buildFallbackLoyaltyMessage(facts: LoyaltyMessageFacts): string {
  const words = LOYALTY_MESSAGE_TEMPLATES[facts.locale][facts.kind];
  return composeLoyaltyMessage(facts, words);
}

export function composeLoyaltyCampaign(
  facts: LoyaltyCampaignFacts,
  words: LoyaltyCampaignWords,
): { subject: string; preheader: string; body: string } {
  const hasTierLabels = facts.tierLabels.length > 0;
  const hasMinLtv = Boolean(facts.minLtv);
  const hasRepeatBuyer = facts.repeatBuyer !== null;
  const activeConditionCount = Number(hasTierLabels) + Number(hasMinLtv) + Number(hasRepeatBuyer);
  const isOrSegment = facts.matchMode === 'any' && activeConditionCount > 1;
  const tierSummary = facts.tierLabels.join(', ');
  const lines: string[] = [words.lead, ''];
  if (facts.locale === 'en') {
    if (isOrSegment) {
      const parts: string[] = [];
      if (hasTierLabels) parts.push(`${tierSummary} tier`);
      if (facts.minLtv) parts.push(`minimum spend ${formatLoyaltyAmount(facts.minLtv, facts.currency, 'en')}`);
      if (facts.repeatBuyer === true) parts.push('repeat buyers');
      else if (facts.repeatBuyer === false) parts.push('non-repeat buyers');
      lines.push(`Dedicated to: Customers matching any of (${parts.join(' or ')}) at ${facts.sellerName}`);
    } else {
      const audienceLine = hasTierLabels
        ? `Dedicated to: ${tierSummary} members of ${facts.sellerName}`
        : facts.repeatBuyer === true
          ? `Dedicated to: Repeat buyers of ${facts.sellerName}`
          : `Dedicated to: Selected customers of ${facts.sellerName}`;
      lines.push(audienceLine);
      if (facts.minLtv) {
        lines.push(`Minimum spend threshold: ${formatLoyaltyAmount(facts.minLtv, facts.currency, 'en')}`);
      }
    }
  } else {
    if (isOrSegment) {
      const parts: string[] = [];
      if (hasTierLabels) parts.push(`hạng ${tierSummary}`);
      if (facts.minLtv) parts.push(`chi tiêu từ ${formatLoyaltyAmount(facts.minLtv, facts.currency, 'vi')}`);
      if (facts.repeatBuyer === true) parts.push('khách hàng mua lại');
      else if (facts.repeatBuyer === false) parts.push('khách hàng chưa mua lại');
      lines.push(`Dành riêng cho: Khách hàng đạt một trong các điều kiện (${parts.join(' hoặc ')}) của ${facts.sellerName}`);
    } else {
      const audienceLine = hasTierLabels
        ? `Dành riêng cho: Khách hàng hạng ${tierSummary} của ${facts.sellerName}`
        : facts.repeatBuyer === true
          ? `Dành riêng cho: Khách hàng mua lại của ${facts.sellerName}`
          : `Dành riêng cho: Khách hàng thuộc phân khúc đã chọn của ${facts.sellerName}`;
      lines.push(audienceLine);
      if (facts.minLtv) {
        lines.push(`Mức chi tiêu từ: ${formatLoyaltyAmount(facts.minLtv, facts.currency, 'vi')}`);
      }
    }
  }
  lines.push('', words.closing);
  return {
    subject: words.subject,
    preheader: words.preheader,
    body: lines.join('\n'),
  };
}

export function buildFallbackLoyaltyCampaign(
  facts: LoyaltyCampaignFacts,
): { subject: string; preheader: string; body: string } {
  return composeLoyaltyCampaign(facts, LOYALTY_CAMPAIGN_TEMPLATES[facts.locale]);
}
