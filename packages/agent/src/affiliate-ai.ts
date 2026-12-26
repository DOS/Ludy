// SPDX-License-Identifier: AGPL-3.0-only
// Uy's monthly CTV / KOC affiliate promo-kit copy draft and Dy's monthly commission settlement summary wording
// (#12847, Wave I3):
// - Both model calls receive ONLY closed enums/flags (zero partner PII, zero affiliate codes, zero VND amounts,
//   zero payout references, zero dates, zero org/partner names, zero URLs).
// - Code strictly validates every returned piece (rejecting digits, links, stealth controls, prompt markup leaks,
//   autonomous directives, obfuscated contacts/links, and known/invented names) and composes exact statement month,
//   affiliate code, order counts, VND figures, settlement status, and org name around them.
// - Deterministic templates guarantee 100% AI-off parity when AI is off, kill-switched, capped, busy, refused, or fails.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type AffiliateAiLocale = 'vi' | 'en';

export interface AffiliatePromoKitWordsRequest {
  locale: AffiliateAiLocale;
  hasTopPartners: boolean;
  hasSharePath: boolean;
  hasOfferFocus: boolean;
}

export interface AffiliatePromoKitWords {
  headline: string;
  bodyLead: string;
  cta: string;
}

export type AffiliatePromoKitWordsResult =
  | { kind: 'words'; words: AffiliatePromoKitWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface AffiliatePromoKitFacts {
  locale: AffiliateAiLocale;
  statementMonth: string;
  orgName: string;
  sharePath: string | null;
  offerFocus: string | null;
}

export interface AffiliateSettlementWordsRequest {
  locale: AffiliateAiLocale;
  settled: boolean;
  hasClawbacks: boolean;
  hasAnomalyFlag: boolean;
}

export interface AffiliateSettlementWords {
  lead: string;
  closing: string;
}

export type AffiliateSettlementWordsResult =
  | { kind: 'words'; words: AffiliateSettlementWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface AffiliateSettlementFacts {
  locale: AffiliateAiLocale;
  orgName: string;
  partnerName: string;
  partnerCode: string;
  statementMonth: string;
  orderCount: number;
  accruedVnd: string;
  clawbackVnd: string;
  netPayableVnd: string;
  settled: boolean;
  payoutRef: string | null;
  hasAnomalyFlag: boolean;
}

export const AFFILIATE_PROMO_HEADLINE_MAX = 140;
export const AFFILIATE_PROMO_BODY_LEAD_MAX = 420;
export const AFFILIATE_PROMO_CTA_MAX = 160;
export const AFFILIATE_SETTLEMENT_LEAD_MAX = 320;
export const AFFILIATE_SETTLEMENT_CLOSING_MAX = 240;

export const AFFILIATE_PROMO_KIT_TEMPLATES: Readonly<Record<AffiliateAiLocale, AffiliatePromoKitWords>> = {
  vi: {
    headline: 'Bộ nội dung giới thiệu sản phẩm tháng mới dành cho cộng tác viên',
    bodyLead:
      'Chia sẻ trải nghiệm thực tế và đường dẫn đặt hàng riêng của bạn để bạn bè, khách hàng dễ dàng xem sản phẩm và đặt mua nhanh chóng ngay trên điện thoại.',
    cta: 'Bấm vào đường dẫn đặt hàng chính thức để xem chi tiết sản phẩm và nhận hỗ trợ trực tiếp.',
  },
  en: {
    headline: 'Monthly collaborator sharing kit for your audience',
    bodyLead:
      'Share your genuine product experience along with your personal order link so followers and friends can browse items and place orders effortlessly on mobile.',
    cta: 'Tap the official order link to explore products and receive direct support.',
  },
};

export const AFFILIATE_SETTLEMENT_TEMPLATES: Readonly<
  Record<AffiliateAiLocale, Readonly<{ settled: AffiliateSettlementWords; pending: AffiliateSettlementWords }>>
> = {
  vi: {
    settled: {
      lead: 'Dạ em xin gửi anh/chị bảng đối soát hoa hồng cộng tác viên đã hoàn tất chốt thanh toán trong kỳ này ạ.',
      closing:
        'Anh/chị vui lòng kiểm tra lại số liệu và phản hồi trực tiếp email này nếu cần hỗ trợ thêm nhé. Cảm ơn anh/chị đã đồng hành cùng đội ngũ ạ.',
    },
    pending: {
      lead: 'Dạ em xin gửi anh/chị bảng tổng hợp hoa hồng cộng tác viên kỳ này để mình cùng đối soát trước khi xác nhận chi trả ạ.',
      closing:
        'Anh/chị kiểm tra lại giúp bên em và phản hồi email này nếu có bất kỳ thắc mắc nào để đội ngũ xử lý kịp thời nhé. Cảm ơn anh/chị nhiều ạ.',
    },
  },
  en: {
    settled: {
      lead: 'Here is your finalized monthly collaborator commission statement with payout confirmation.',
      closing:
        'Please review the summary and reply directly to this email if you have any questions. Thank you for partnering with us.',
    },
    pending: {
      lead: 'Here is your monthly collaborator commission summary for review ahead of payout confirmation.',
      closing:
        'Please review the figures and reply to this email if anything needs clarification. Thank you for your partnership.',
    },
  },
};

export function affiliatePromoKitInstructions(locale: AffiliateAiLocale): string {
  if (locale === 'en') {
    return [
      'You are Uy, the marketing coworker of a small business. Write three short plain-text fields (headline, bodyLead, cta) for a monthly collaborator/KOC promo kit draft that a person will review before sharing with partners.',
      'Write in English. Warm, practical, natural, concise, no hype, no markdown, no hashtags, no bullet lists, no emoji, no signature.',
      'The system appends the business name, month, and official share link; you are given none of them. Never write any digit, currency amount, commission percentage, discount promise, affiliate code, link, email, phone number, or person/business name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Uy, the marketing coworker of a small business in Vietnam. Write three short plain-text fields (headline, bodyLead, cta) for a monthly collaborator/KOC promo kit draft that a person will review before sharing with partners.',
    'Write in Vietnamese. Warm, practical, natural, concise, no hype, no markdown, no hashtags, no bullet lists, no emoji, no signature.',
    'The system appends the business name, month, and official share link; you are given none of them. Never write any digit, currency amount, commission percentage, discount promise, affiliate code, link, email, phone number, or person/business name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function affiliatePromoKitPrompt(request: AffiliatePromoKitWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Active top collaborators present this month: ${request.hasTopPartners ? 'yes' : 'no'}.`,
    `Official share link will be appended by system: ${request.hasSharePath ? 'yes' : 'no'}.`,
    `Optional focus note appended by system: ${request.hasOfferFocus ? 'yes' : 'no'}.`,
    'Write only headline, bodyLead, and cta without any digits.',
  ].join('\n');
}

export function affiliateSettlementInstructions(locale: AffiliateAiLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces (lead and closing) for a monthly collaborator commission statement email that a person will review and approve before sending.',
      'Write in English. Keep each piece to one or two plain sentences. Polite, transparent, concise, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the collaborator code, statement month, exact paid order count, accrued VND, clawback adjustments, net payable VND, and payout status between your two pieces; you are given none of them. Never write any digit, currency amount, code, date, link, email, phone number, or person/business name, and never promise payout dates or accounting entries.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces (lead and closing) for a monthly collaborator commission statement email that a person will review and approve before sending.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the collaborator politely as "anh/chị". Polite, transparent, concise, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the collaborator code, statement month, exact paid order count, accrued VND, clawback adjustments, net payable VND, and payout status between your two pieces; you are given none of them. Never write any digit, currency amount, code, date, link, email, phone number, or person/business name, and never promise payout dates or accounting entries.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function affiliateSettlementPrompt(request: AffiliateSettlementWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Statement already settled: ${request.settled ? 'yes' : 'no'}.`,
    `Return or cancellation clawbacks present: ${request.hasClawbacks ? 'yes' : 'no'}.`,
    `Unusually high clawback adjustment flagged for human verification: ${request.hasAnomalyFlag ? 'yes' : 'no'}.`,
    'Write only lead and closing without any digits or names.',
  ].join('\n');
}

function cleanLine(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
}

function checkPlainPiece(
  text: string,
  maxLen: number,
  names: readonly string[],
  locale: AffiliateAiLocale,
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

export function checkAffiliatePromoKitWords(
  names: readonly string[],
  output: { headline?: string; bodyLead?: string; cta?: string } | null,
  locale: AffiliateAiLocale = 'vi',
): AffiliatePromoKitWordsResult {
  const headline = cleanLine(output?.headline);
  const bodyLead = cleanLine(output?.bodyLead);
  const cta = cleanLine(output?.cta);
  const problem =
    checkPlainPiece(headline, AFFILIATE_PROMO_HEADLINE_MAX, names, locale, false) ??
    checkPlainPiece(bodyLead, AFFILIATE_PROMO_BODY_LEAD_MAX, names, locale, false) ??
    checkPlainPiece(cta, AFFILIATE_PROMO_CTA_MAX, names, locale, false);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { headline, bodyLead, cta } };
}

export function checkAffiliateSettlementWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: AffiliateAiLocale = 'vi',
): AffiliateSettlementWordsResult {
  const lead = cleanLine(output?.lead);
  const closing = cleanLine(output?.closing);
  const problem =
    checkPlainPiece(lead, AFFILIATE_SETTLEMENT_LEAD_MAX, names, locale, true) ??
    checkPlainPiece(closing, AFFILIATE_SETTLEMENT_CLOSING_MAX, names, locale, true);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { lead, closing } };
}

function formatVndMoney(amount: string, locale: AffiliateAiLocale): string {
  const formatted = crmFollowupAmount(amount, 'VND');
  if (locale === 'en') {
    return formatted.replace(/\s+đồng$/, ' VND');
  }
  return formatted;
}

export function composeAffiliatePromoKit(
  facts: AffiliatePromoKitFacts,
  words: AffiliatePromoKitWords,
): { headline: string; caption: string; ctaText: string } {
  const focusClean = facts.offerFocus?.trim() || '';
  if (facts.locale === 'en') {
    const captionLines = [
      words.bodyLead,
      ...(focusClean ? ['', `Featured highlight: ${focusClean}`] : []),
      ...(facts.sharePath ? ['', `Official order link: ${facts.sharePath}`] : []),
      '',
      `${words.cta} (${facts.orgName} - ${facts.statementMonth})`,
    ];
    return {
      headline: `${words.headline} (${facts.statementMonth})`.slice(0, 180),
      caption: captionLines.join('\n'),
      ctaText: words.cta,
    };
  }
  const captionLines = [
    words.bodyLead,
    ...(focusClean ? ['', `Điểm nhấn nổi bật: ${focusClean}`] : []),
    ...(facts.sharePath ? ['', `Link đặt hàng chính thức: ${facts.sharePath}`] : []),
    '',
    `${words.cta} (${facts.orgName} - kỳ ${facts.statementMonth})`,
  ];
  return {
    headline: `${words.headline} (${facts.statementMonth})`.slice(0, 180),
    caption: captionLines.join('\n'),
    ctaText: words.cta,
  };
}

export function buildFallbackAffiliatePromoKit(
  facts: AffiliatePromoKitFacts,
): { headline: string; caption: string; ctaText: string } {
  return composeAffiliatePromoKit(facts, AFFILIATE_PROMO_KIT_TEMPLATES[facts.locale]);
}

export function composeAffiliateSettlementNotice(
  facts: AffiliateSettlementFacts,
  words: AffiliateSettlementWords,
): { subject: string; body: string } {
  const accruedText = formatVndMoney(facts.accruedVnd, facts.locale);
  const clawbackText = formatVndMoney(facts.clawbackVnd, facts.locale);
  const netText = formatVndMoney(facts.netPayableVnd, facts.locale);

  if (facts.locale === 'en') {
    const subject = `[${facts.orgName}] Affiliate Commission Statement ${facts.statementMonth} (${facts.partnerCode})`.slice(
      0,
      160,
    );
    const lines = [
      `Hello ${facts.partnerName},`,
      '',
      words.lead,
      '',
      `Collaborator code: ${facts.partnerCode}`,
      `Statement month: ${facts.statementMonth}`,
      `Paid orders: ${facts.orderCount}`,
      `Gross accrued commission: ${accruedText}`,
      `Return/cancel clawbacks: ${clawbackText}`,
      `Net payable: ${netText}`,
      `Status: ${facts.settled ? `Settled (ref: ${facts.payoutRef ?? '-'})` : 'Pending payout confirmation'}`,
      ...(facts.hasAnomalyFlag
        ? ['Note: This statement includes significant return/cancellation clawback adjustments for verification.']
        : []),
      '',
      words.closing,
      '',
      facts.orgName,
    ];
    return { subject, body: lines.join('\n').slice(0, 2000) };
  }

  const subject = `[${facts.orgName}] Bảng đối soát hoa hồng CTV kỳ ${facts.statementMonth} (${facts.partnerCode})`.slice(
    0,
    160,
  );
  const lines = [
    `Chào ${facts.partnerName},`,
    '',
    words.lead,
    '',
    `Mã CTV: ${facts.partnerCode}`,
    `Kỳ đối soát: ${facts.statementMonth}`,
    `Số đơn đã thanh toán: ${facts.orderCount} đơn`,
    `Hoa hồng ghi nhận: ${accruedText}`,
    `Điều chỉnh hoàn trả / hủy đơn: ${clawbackText}`,
    `Thực nhận kỳ này: ${netText}`,
    `Trạng thái: ${facts.settled ? `Đã chốt chi trả (mã tham chiếu: ${facts.payoutRef ?? '-'})` : 'Đang chờ xác nhận chuyển khoản'}`,
    ...(facts.hasAnomalyFlag
      ? ['Lưu ý: Kỳ này có khoản điều chỉnh giảm do hoàn trả / hủy đơn đáng chú ý, anh/chị vui lòng đối chiếu kỹ.']
      : []),
    '',
    words.closing,
    '',
    facts.orgName,
  ];
  return { subject, body: lines.join('\n').slice(0, 2000) };
}

export function buildFallbackAffiliateSettlementNotice(
  facts: AffiliateSettlementFacts,
): { subject: string; body: string } {
  const bucket = facts.settled ? 'settled' : 'pending';
  return composeAffiliateSettlementNotice(facts, AFFILIATE_SETTLEMENT_TEMPLATES[facts.locale][bucket]);
}
