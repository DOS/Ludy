// SPDX-License-Identifier: AGPL-3.0-only
// Dy's operational lead-scoring "why hot" brief and approval-gated follow-up draft wording (#13109, Wave J2):
// The model receives ZERO customer PII, org names, deal titles, scores, dates, or URLs - only closed enums
// and boolean flags (locale, tier, surging, topSignalTypes, suggestedAction, contact/deal availability flags).
// Code strictly validates every returned sentence (no digits, links, stealth controls, prompt markup leaks,
// autonomous action directives, or invented/known names) and composes exact grounded facts around them.
// Deterministic VI and EN templates guarantee 100% AI-off parity when AI is off, kill-switched, capped,
// busy, refused, or fails. Dy never sends outbound messages automatically and never acts as a chatbot.
import { inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type LeadScoreWordingLocale = 'vi' | 'en';

export type LeadScoreSignalType =
  | 'inbox_reply'
  | 'catalog_checkout'
  | 'restock_waitlist'
  | 'booking_scheduled'
  | 'email_engagement'
  | 'quote_viewed'
  | 'quote_requested'
  | 'repeat_paid_order'
  | 'email_bounced';

export type LeadScoreTier = 'hot' | 'warm' | 'cold';

export type LeadScoreFollowupAction = 'message' | 'quote' | 'task';

export interface LeadScoreFactor {
  signalType: LeadScoreSignalType;
  points: number;
  rawPoints: number;
  decayFactor: number;
  count: number;
  lastOccurredAt: string;
}

export interface LeadScoreFollowupWordsRequest {
  locale: LeadScoreWordingLocale;
  tier: LeadScoreTier;
  surging: boolean;
  topSignalTypes: readonly LeadScoreSignalType[];
  suggestedAction: LeadScoreFollowupAction;
  hasOpenDeal: boolean;
  hasConversation: boolean;
  hasEmail: boolean;
  hasPhone: boolean;
}

export interface LeadScoreFollowupWords {
  whyHotNote: string;
  draftLead: string;
  draftClosing: string;
}

export type LeadScoreFollowupWordsResult =
  | { kind: 'words'; words: LeadScoreFollowupWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface LeadScoreFollowupFacts {
  locale: LeadScoreWordingLocale;
  orgName: string;
  partyName: string;
  score: number;
  scoreDelta: number;
  tier: LeadScoreTier;
  topFactors: readonly LeadScoreFactor[];
  latestDealTitle: string | null;
  hasOpenDeal: boolean;
  hasConversation: boolean;
  hasEmail: boolean;
  hasPhone: boolean;
}

export interface ComposedLeadScoreFollowup {
  whyHotBrief: string;
  suggestedAction: LeadScoreFollowupAction;
  draftSubject: string;
  draftBody: string;
  suggestedTaskTitle: string;
}

export const LEAD_SCORE_WHY_HOT_MAX = 260;
export const LEAD_SCORE_DRAFT_LEAD_MAX = 320;
export const LEAD_SCORE_DRAFT_CLOSING_MAX = 240;

const SIGNAL_LABELS: Readonly<Record<LeadScoreWordingLocale, Readonly<Record<LeadScoreSignalType, string>>>> = {
  vi: {
    inbox_reply: 'phản hồi gần đây trong Hộp thư',
    catalog_checkout: 'đặt hàng qua mini-catalog',
    restock_waitlist: 'đăng ký chờ hàng về',
    booking_scheduled: 'đã đặt lịch hẹn',
    email_engagement: 'mở hoặc bấm liên kết email',
    quote_viewed: 'đã xem báo giá',
    quote_requested: 'yêu cầu hoặc nhận báo giá',
    repeat_paid_order: 'khách quay lại đã thanh toán',
    email_bounced: 'email bị trả lại',
  },
  en: {
    inbox_reply: 'recent inbox reply',
    catalog_checkout: 'mini-catalog checkout',
    restock_waitlist: 'restock waitlist signup',
    booking_scheduled: 'scheduled booking',
    email_engagement: 'email open or click',
    quote_viewed: 'viewed quote',
    quote_requested: 'quote requested or sent',
    repeat_paid_order: 'repeat paid order',
    email_bounced: 'bounced email',
  },
};

const TIER_LABELS: Readonly<Record<LeadScoreWordingLocale, Readonly<Record<LeadScoreTier, string>>>> = {
  vi: { hot: 'Khách nóng', warm: 'Khách ấm', cold: 'Khách lạnh' },
  en: { hot: 'Hot lead', warm: 'Warm lead', cold: 'Cold lead' },
};

export const LEAD_SCORE_FOLLOWUP_TEMPLATES: Readonly<
  Record<LeadScoreWordingLocale, Readonly<Record<LeadScoreTier, LeadScoreFollowupWords>>>
> = {
  vi: {
    hot: {
      whyHotNote:
        'Khách hàng đang có mức độ tương tác mua hàng nổi bật gần đây, nên ưu tiên liên hệ sớm để chốt nhu cầu và tránh nguội cơ hội.',
      draftLead:
        'Dạ em thấy anh/chị vừa quan tâm và tương tác với sản phẩm/dịch vụ của bên em gần đây, nên em nhắn nhanh để hỗ trợ tư vấn chi tiết hơn ạ.',
      draftClosing:
        'Anh/chị có cần em gửi thêm thông tin, bảng giá phù hợp hoặc hẹn trao đổi ngắn trong hôm nay không ạ?',
    },
    warm: {
      whyHotNote:
        'Khách hàng đã có tín hiệu quan tâm bước đầu, phù hợp để hỏi thăm nhẹ nhàng và làm rõ nhu cầu cụ thể.',
      draftLead:
        'Dạ em ghé hỏi thăm xem anh/chị có cần bên em hỗ trợ thêm thông tin về sản phẩm/dịch vụ anh/chị đang cân nhắc không ạ.',
      draftClosing:
        'Nếu anh/chị cần tư vấn hoặc báo giá nhanh, cứ nhắn lại cho bên em bất cứ lúc nào nhé.',
    },
    cold: {
      whyHotNote:
        'Hiện chưa có nhiều tín hiệu tương tác gần đây, phù hợp để tạo việc kiểm tra lại thông tin và giữ liên hệ định kỳ.',
      draftLead:
        'Dạ lâu rồi bên em chưa có dịp trao đổi lại, em xin phép hỏi thăm tình hình và nhu cầu sắp tới của anh/chị ạ.',
      draftClosing:
        'Khi nào anh/chị có kế hoạch mới cần hỗ trợ, cứ nhắn trực tiếp cho bên em nhé.',
    },
  },
  en: {
    hot: {
      whyHotNote:
        'This lead shows strong recent buying signals and should be prioritized for a prompt, helpful follow-up.',
      draftLead:
        'Thanks for your recent interest and engagement with us. I wanted to follow up right away to make sure you have everything you need.',
      draftClosing:
        'Would it help if we walk through options, share an updated quote, or schedule a quick call today?',
    },
    warm: {
      whyHotNote:
        'This lead has active early interest and is ready for a friendly check-in to clarify next steps.',
      draftLead:
        'Checking in to see if you have any questions about what you recently explored with our team.',
      draftClosing:
        'Reply anytime if we can share details or put together a tailored quote for you.',
    },
    cold: {
      whyHotNote:
        'Recent engagement is light, making this a good candidate for a low-pressure check-in task.',
      draftLead:
        'It has been a little while since we last connected, and I wanted to check in on any upcoming needs you may have.',
      draftClosing:
        'Feel free to reply whenever the timing is right and we will be glad to help.',
    },
  },
};

export function recommendedLeadScoreAction(facts: {
  topFactors: readonly Pick<LeadScoreFactor, 'signalType' | 'points'>[];
  hasConversation: boolean;
  hasEmail: boolean;
  hasPhone: boolean;
}): LeadScoreFollowupAction {
  const positiveSignals = new Set(
    facts.topFactors.filter((f) => f.points > 0).map((f) => f.signalType),
  );
  if (positiveSignals.has('quote_requested') || positiveSignals.has('quote_viewed')) {
    return 'quote';
  }
  if (facts.hasConversation || facts.hasEmail || facts.hasPhone) {
    return 'message';
  }
  return 'task';
}

export function leadScoreFollowupInstructions(locale: LeadScoreWordingLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales operations coworker of a small business. Write three short plain-text pieces for a human salesperson to review before taking action:',
      '1. whyHotNote: one concise plain sentence explaining why this lead deserves priority follow-up based only on the signal categories given.',
      '2. draftLead: one or two warm, polite opening sentences for a 1-to-1 follow-up message draft.',
      '3. draftClosing: one or two brief polite closing sentences inviting the customer to reply.',
      'Write in English. Concise, respectful, practical, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'Never claim any message was already sent or any task was already created. The system inserts the lead name, score, signal breakdown, deal title, and shop signature around your words; you are given none of them.',
      'Never write any digit, score number, currency amount, percentage, date, link, email, phone number, or business/person name.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales operations coworker of a small business in Vietnam. Write three short plain-text pieces for a human salesperson to review before taking action:',
    '1. whyHotNote: one concise plain sentence explaining why this lead deserves priority follow-up based only on the signal categories given.',
    '2. draftLead: one or two warm, polite opening sentences for a 1-to-1 follow-up message draft addressing the customer as "anh/chị".',
    '3. draftClosing: one or two brief polite closing sentences inviting the customer to reply.',
    'Write in Vietnamese. Concise, respectful, practical, no hype, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'Never claim any message was already sent or any task was already created. The system inserts the lead name, score, signal breakdown, deal title, and shop signature around your words; you are given none of them.',
    'Never write any digit, score number, currency amount, percentage, date, link, email, phone number, or business/person name.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function leadScoreFollowupPrompt(request: LeadScoreFollowupWordsRequest): string {
  const signals =
    request.topSignalTypes.length > 0 ? request.topSignalTypes.join(', ') : 'none';
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Lead tier: ${request.tier}.`,
    `Score surged recently: ${request.surging ? 'yes' : 'no'}.`,
    `Top signal categories: ${signals}.`,
    `Recommended human action: ${request.suggestedAction}.`,
    `Has open deal: ${request.hasOpenDeal ? 'yes' : 'no'}.`,
    `Has active inbox conversation: ${request.hasConversation ? 'yes' : 'no'}.`,
    `Has contact email or phone: ${request.hasEmail || request.hasPhone ? 'yes' : 'no'}.`,
    'Write only whyHotNote, draftLead, and draftClosing.',
  ].join('\n');
}

function cleanLine(value: string | undefined): string {
  return (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
}

const LEAD_SCORE_AUTONOMOUS_EN_RE =
  /(?<![\p{L}\p{N}])(?<!not\s)(?<!never\s)(?<!no\s)(?:automatically\s+(?:send|sent|charge|charged|bill|billed|approve|approved|wire|wired|create|created|dispatch|dispatched)|auto[- ]?(?:send|charge|bill|dispatch))(?![\p{L}\p{N}])/iu;

function checkPlainPiece(
  text: string,
  maxLen: number,
  names: readonly string[],
  locale: LeadScoreWordingLocale,
): 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' | null {
  if (text === '') return 'EMPTY';
  if (Array.from(text).length > maxLen) return 'TOO_LONG';
  if (
    hasStealthControls(text) ||
    hasPromptMarkupLeak(text) ||
    hasAutonomousActionDirective(text) ||
    LEAD_SCORE_AUTONOMOUS_EN_RE.test(text)
  ) {
    return 'TAINTED';
  }
  const problem = reminderTextProblem(text, '');
  if (problem) return problem;
  if (hasObfuscatedContactOrLink(text, [])) return 'TAINTED';
  if (saysName(text, names)) return 'NAME';
  if (locale === 'vi' && inventsName(text)) return 'NAME';
  return null;
}

export function checkLeadScoreFollowupWords(
  names: readonly string[],
  output: { whyHotNote?: string; draftLead?: string; draftClosing?: string } | null,
  locale: LeadScoreWordingLocale = 'vi',
): LeadScoreFollowupWordsResult {
  const whyHotNote = cleanLine(output?.whyHotNote);
  const draftLead = cleanLine(output?.draftLead);
  const draftClosing = cleanLine(output?.draftClosing);
  const problem =
    checkPlainPiece(whyHotNote, LEAD_SCORE_WHY_HOT_MAX, names, locale) ??
    checkPlainPiece(draftLead, LEAD_SCORE_DRAFT_LEAD_MAX, names, locale) ??
    checkPlainPiece(draftClosing, LEAD_SCORE_DRAFT_CLOSING_MAX, names, locale);
  if (problem) return { kind: 'none', code: problem };
  return { kind: 'words', words: { whyHotNote, draftLead, draftClosing } };
}

function formatSignalSummary(
  locale: LeadScoreWordingLocale,
  topFactors: readonly LeadScoreFactor[],
): string {
  const labels = SIGNAL_LABELS[locale];
  const parts = topFactors.slice(0, 3).map((factor) => {
    const sign = factor.points >= 0 ? `+${factor.points}` : `${factor.points}`;
    return `${labels[factor.signalType]} (${sign})`;
  });
  return parts.join(', ');
}

export function composeLeadScoreFollowup(
  facts: LeadScoreFollowupFacts,
  words: LeadScoreFollowupWords,
): ComposedLeadScoreFollowup {
  const suggestedAction = recommendedLeadScoreAction(facts);
  const signalText = formatSignalSummary(facts.locale, facts.topFactors);
  const deltaText =
    facts.scoreDelta > 0
      ? `, +${facts.scoreDelta}`
      : facts.scoreDelta < 0
        ? `, ${facts.scoreDelta}`
        : '';

  if (facts.locale === 'en') {
    const tierLabel = TIER_LABELS.en[facts.tier];
    const header = signalText
      ? `${tierLabel} (${facts.score}/100${deltaText}) driven by ${signalText}.`
      : `${tierLabel} (${facts.score}/100${deltaText}).`;
    const whyHotBrief = `${header} ${words.whyHotNote}`.trim();
    const draftSubject = facts.latestDealTitle
      ? `Following up on ${facts.latestDealTitle} - ${facts.orgName}`
      : `Quick follow-up from ${facts.orgName}`;
    const blocks: string[] = [`Hi ${facts.partyName},`, words.draftLead];
    if (facts.latestDealTitle) {
      blocks.push(`Regarding: ${facts.latestDealTitle}`);
    }
    blocks.push(words.draftClosing, `Best regards,\n${facts.orgName}`);
    const suggestedTaskTitle =
      facts.tier === 'hot'
        ? `Follow up hot lead: ${facts.partyName}`
        : `Follow up lead: ${facts.partyName}`;
    return {
      whyHotBrief,
      suggestedAction,
      draftSubject: draftSubject.slice(0, 160),
      draftBody: blocks.join('\n\n'),
      suggestedTaskTitle: suggestedTaskTitle.slice(0, 200),
    };
  }

  const tierLabel = TIER_LABELS.vi[facts.tier];
  const header = signalText
    ? `${tierLabel} (${facts.score}/100${deltaText}) từ tín hiệu: ${signalText}.`
    : `${tierLabel} (${facts.score}/100${deltaText}).`;
  const whyHotBrief = `${header} ${words.whyHotNote}`.trim();
  const draftSubject = facts.latestDealTitle
    ? `[${facts.orgName}] Trao đổi tiếp về ${facts.latestDealTitle}`
    : `[${facts.orgName}] Hỗ trợ tư vấn nhanh cho anh/chị`;
  const blocks: string[] = [`Xin chào ${facts.partyName},`, words.draftLead];
  if (facts.latestDealTitle) {
    blocks.push(`Nội dung đang trao đổi: ${facts.latestDealTitle}`);
  }
  blocks.push(words.draftClosing, `Trân trọng,\n${facts.orgName}`);
  const suggestedTaskTitle =
    facts.tier === 'hot'
      ? `Liên hệ khách nóng: ${facts.partyName}`
      : `Chăm sóc khách hàng: ${facts.partyName}`;
  return {
    whyHotBrief,
    suggestedAction,
    draftSubject: draftSubject.slice(0, 160),
    draftBody: blocks.join('\n\n'),
    suggestedTaskTitle: suggestedTaskTitle.slice(0, 200),
  };
}

export function buildFallbackLeadScoreFollowup(
  facts: LeadScoreFollowupFacts,
): ComposedLeadScoreFollowup {
  const words = LEAD_SCORE_FOLLOWUP_TEMPLATES[facts.locale][facts.tier];
  return composeLeadScoreFollowup(facts, words);
}
