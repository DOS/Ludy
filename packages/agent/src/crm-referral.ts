// SPDX-License-Identifier: AGPL-3.0-only
// Dy's referral reward thank-you + voucher delivery wording & Uy's VIP referral-invite campaign wording (#12507, Wave G3):
// The model receives ZERO customer PII, ZERO voucher/referral codes, ZERO amounts, ZERO contact details, and ZERO URLs -
// only closed flags/enums (locale, hasVoucher, hasShareLink, hasMinOrder).
// Code validates every word strictly (no digits, links, stealth controls, prompt markup leaks, autonomous
// action directives, or invented/known names) and composes exact voucher/referral code facts around them.
// Deterministic VI/EN templates guarantee 100% AI-off parity when AI is off, kill-switched, capped, busy, refused, or fails.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type ReferralWordingLocale = 'vi' | 'en';

export interface ReferralMessageWordsRequest {
  locale: ReferralWordingLocale;
  hasVoucher: boolean;
  hasShareLink: boolean;
}

export interface ReferralMessageWords {
  lead: string;
  closing: string;
}

export type ReferralMessageWordsResult =
  | { kind: 'words'; words: ReferralMessageWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface ReferralMessageFacts {
  locale: ReferralWordingLocale;
  referralCode: string | null;
  sharePath: string | null;
  voucherCode: string | null;
  voucherDiscountKind: 'percent' | 'fixed' | null;
  voucherDiscountValue: string | null;
  voucherExpiresAt: string | null;
  currency: string;
  totalSuccessfulReferrals: number;
  sellerName: string;
}

export interface ReferralCampaignWordsRequest {
  locale: ReferralWordingLocale;
  hasMinOrder: boolean;
  hasShareBasePath: boolean;
}

export interface ReferralCampaignWords {
  subject: string;
  lead: string;
  closing: string;
}

export type ReferralCampaignWordsResult =
  | { kind: 'words'; words: ReferralCampaignWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface ReferralCampaignFacts {
  locale: ReferralWordingLocale;
  tierLabels: readonly string[];
  refereeDiscountKind: 'percent' | 'fixed';
  refereeDiscountValue: string;
  referrerRewardKind: 'percent' | 'fixed';
  referrerRewardValue: string;
  minOrderAmount: string;
  currency: string;
  sellerName: string;
}

export const REFERRAL_MESSAGE_LEAD_MAX = 320;
export const REFERRAL_MESSAGE_CLOSING_MAX = 240;
export const REFERRAL_CAMPAIGN_SUBJECT_MAX = 120;
export const REFERRAL_CAMPAIGN_LEAD_MAX = 420;
export const REFERRAL_CAMPAIGN_CLOSING_MAX = 260;

export const REFERRAL_MESSAGE_TEMPLATES: Readonly<Record<ReferralWordingLocale, ReferralMessageWords>> = {
  vi: {
    lead: 'Dạ em xin chân thành cảm ơn anh/chị đã giới thiệu bạn bè ủng hộ cửa hàng ạ.',
    closing: 'Anh/chị có thể sử dụng mã thưởng ở đơn hàng tiếp theo hoặc chia sẻ thêm mã giới thiệu cho bạn bè nhé. Cần hỗ trợ thêm anh/chị cứ nhắn em ạ.',
  },
  en: {
    lead: 'Thank you sincerely for referring a friend to our store.',
    closing: 'You can apply your reward voucher on your next order and keep sharing your personal referral code anytime. Reply here whenever you need help.',
  },
};

export const REFERRAL_CAMPAIGN_TEMPLATES: Readonly<Record<ReferralWordingLocale, ReferralCampaignWords>> = {
  vi: {
    subject: 'Giới thiệu bạn bè, cùng nhận ưu đãi đặc biệt từ cửa hàng',
    lead: 'Cảm ơn anh/chị đã luôn tin tưởng và đồng hành cùng chúng tôi. Như một lời tri ân dành riêng cho khách hàng thân thiết, anh/chị có thể chia sẻ mã giới thiệu cá nhân để bạn bè được giảm giá ở đơn đầu tiên và anh/chị nhận ngay mã thưởng tự động.',
    closing: 'Anh/chị mở cổng khách hàng hoặc nhắn trực tiếp cho chúng tôi để lấy mã giới thiệu cá nhân và chia sẻ ngay nhé. Trân trọng cảm ơn anh/chị.',
  },
  en: {
    subject: 'Share with friends and unlock referral rewards together',
    lead: 'Thank you for being one of our valued customers. Share your personal referral code so your friends enjoy a welcome discount on their first order and you automatically receive a single-use reward voucher.',
    closing: 'Open your customer hub or reply directly to get your personal referral code and share it anytime. Warm regards.',
  },
};

export function referralMessageInstructions(locale: ReferralWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a customer referral thank-you and reward voucher message that a person will review before sending: a brief warm lead-in before the voucher/referral facts, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, respectful, concise, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the exact voucher code, discount value, expiry date, and referral code between your two pieces; you are given none of them. Never write any digit, currency amount, percentage, promo code, referral code, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a customer referral thank-you and reward voucher message that a person will review before sending: a brief warm lead-in before the voucher/referral facts, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, respectful, concise, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the exact voucher code, discount value, expiry date, and referral code between your two pieces; you are given none of them. Never write any digit, currency amount, percentage, promo code, referral code, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function referralMessagePrompt(request: ReferralMessageWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Includes an active reward voucher code: ${request.hasVoucher ? 'yes' : 'no'}.`,
    `Includes a shareable referral link: ${request.hasShareLink ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function referralCampaignInstructions(locale: ReferralWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Uy, the marketing coworker of a small business. Write three short plain-text fields (subject, lead, closing) for a VIP customer referral-invite campaign email draft that a person will review before sending.',
      'Write in English. Warm, appreciative, concise, professional, no spammy punctuation, no markdown, no HTML, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the exact friend discount, referrer reward, and minimum order facts between lead and closing; you are given none of them. Never write any digit, currency amount, percentage, promo code, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Uy, the marketing coworker of a small business in Vietnam. Write three short plain-text fields (subject, lead, closing) for a VIP customer referral-invite campaign email draft that a person will review before sending.',
    'Write in Vietnamese. Address recipients politely as "anh/chị". Warm, appreciative, concise, professional, no spammy punctuation, no markdown, no HTML, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the exact friend discount, referrer reward, and minimum order facts between lead and closing; you are given none of them. Never write any digit, currency amount, percentage, promo code, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function referralCampaignPrompt(request: ReferralCampaignWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Program has a minimum qualifying order amount: ${request.hasMinOrder ? 'yes' : 'no'}.`,
    `Org has a shareable landing/bio page link ready: ${request.hasShareBasePath ? 'yes' : 'no'}.`,
    'Write only subject, lead, and closing.',
  ].join('\n');
}

function cleanLine(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
}

function checkPlainPiece(
  text: string,
  maxLen: number,
  names: readonly string[],
  locale: ReferralWordingLocale,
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

export function checkReferralMessageWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: ReferralWordingLocale = 'vi',
): ReferralMessageWordsResult {
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(lead, REFERRAL_MESSAGE_LEAD_MAX, names, locale) ??
    checkPlainPiece(closing, REFERRAL_MESSAGE_CLOSING_MAX, names, locale);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { lead, closing } };
}

export function checkReferralCampaignWords(
  names: readonly string[],
  output: { subject?: string; lead?: string; closing?: string } | null,
  locale: ReferralWordingLocale = 'vi',
): ReferralCampaignWordsResult {
  const subject = cleanLine(output?.subject);
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(subject, REFERRAL_CAMPAIGN_SUBJECT_MAX, names, locale) ??
    checkPlainPiece(lead, REFERRAL_CAMPAIGN_LEAD_MAX, names, locale) ??
    checkPlainPiece(closing, REFERRAL_CAMPAIGN_CLOSING_MAX, names, locale);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { subject, lead, closing } };
}

function formatMoneyForLocale(amount: string, currency: string, locale: ReferralWordingLocale): string {
  const formatted = crmFollowupAmount(amount, currency);
  if (locale === 'en' && currency.trim().toUpperCase() === 'VND') {
    return formatted.replace(/\s+đồng$/, ' VND');
  }
  return formatted;
}

function formatDiscountValue(
  kind: 'percent' | 'fixed',
  value: string,
  currency: string,
  locale: ReferralWordingLocale,
): string {
  return kind === 'percent' ? `${value}%` : formatMoneyForLocale(value, currency, locale);
}

export function composeReferralMessage(facts: ReferralMessageFacts, words: ReferralMessageWords): string {
  const lines: string[] = [words.lead, ''];
  if (facts.locale === 'en') {
    if (facts.voucherCode && facts.voucherDiscountKind && facts.voucherDiscountValue) {
      const valueText = formatDiscountValue(facts.voucherDiscountKind, facts.voucherDiscountValue, facts.currency, 'en');
      lines.push(`Reward voucher code: ${facts.voucherCode} (${valueText} off, single-use)`);
      if (facts.voucherExpiresAt) {
        lines.push(`Valid until: ${facts.voucherExpiresAt.slice(0, 10)}`);
      }
    }
    if (facts.referralCode) {
      lines.push(`Your personal referral code: ${facts.referralCode}`);
    }
    if (facts.sharePath) {
      lines.push(`Shareable link path: ${facts.sharePath}`);
    }
  } else {
    if (facts.voucherCode && facts.voucherDiscountKind && facts.voucherDiscountValue) {
      const valueText = formatDiscountValue(facts.voucherDiscountKind, facts.voucherDiscountValue, facts.currency, 'vi');
      lines.push(`Mã thưởng của anh/chị: ${facts.voucherCode} (giảm ${valueText}, dùng 1 lần)`);
      if (facts.voucherExpiresAt) {
        lines.push(`Hạn sử dụng: ${facts.voucherExpiresAt.slice(0, 10)}`);
      }
    }
    if (facts.referralCode) {
      lines.push(`Mã giới thiệu cá nhân: ${facts.referralCode}`);
    }
    if (facts.sharePath) {
      lines.push(`Liên kết chia sẻ: ${facts.sharePath}`);
    }
  }
  lines.push('', words.closing);
  return lines.join('\n');
}

export function buildFallbackReferralMessage(facts: ReferralMessageFacts): string {
  return composeReferralMessage(facts, REFERRAL_MESSAGE_TEMPLATES[facts.locale]);
}

export function composeReferralCampaign(
  facts: ReferralCampaignFacts,
  words: ReferralCampaignWords,
): { subject: string; bodyText: string } {
  const friendOffer = formatDiscountValue(facts.refereeDiscountKind, facts.refereeDiscountValue, facts.currency, facts.locale);
  const referrerOffer = formatDiscountValue(facts.referrerRewardKind, facts.referrerRewardValue, facts.currency, facts.locale);
  const minOrderText = formatMoneyForLocale(facts.minOrderAmount, facts.currency, facts.locale);
  const tierSummary = facts.tierLabels.join(', ');
  const lines: string[] = [words.lead, ''];
  if (facts.locale === 'en') {
    if (tierSummary) {
      lines.push(`Invited segment: ${tierSummary} customers of ${facts.sellerName}`);
    }
    lines.push(`Friend welcome offer: ${friendOffer} off their first order`);
    lines.push(`Your reward: ${referrerOffer} single-use voucher per qualifying referred order (minimum ${minOrderText})`);
  } else {
    if (tierSummary) {
      lines.push(`Dành riêng cho: Khách hàng hạng ${tierSummary} của ${facts.sellerName}`);
    }
    lines.push(`Ưu đãi cho bạn bè: Giảm ${friendOffer} cho đơn hàng đầu tiên`);
    lines.push(`Thưởng cho anh/chị: Mã giảm ${referrerOffer} (dùng 1 lần) khi đơn đầu từ ${minOrderText} hoàn tất thanh toán`);
  }
  lines.push('', words.closing);
  return { subject: words.subject, bodyText: lines.join('\n') };
}

export function buildFallbackReferralCampaign(facts: ReferralCampaignFacts): { subject: string; bodyText: string } {
  return composeReferralCampaign(facts, REFERRAL_CAMPAIGN_TEMPLATES[facts.locale]);
}
