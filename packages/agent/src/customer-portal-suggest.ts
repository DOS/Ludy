// SPDX-License-Identifier: AGPL-3.0-only
// Dy's Unified Customer Self-Service Hub inbox link suggestion wording (#12389, Wave F3):
// The model writes ONLY a brief polite lead-in and closing in Vietnamese or English, told zero customer
// messages, zero names, zero numbers, zero order/quote/retainer/booking details, and zero URLs.
// Code validates the words strictly (no digits, links, stealth controls, markup leaks, autonomous directives,
// or invented names) and composes the customer portal URL around them. Falls back deterministically to fixed
// templates when AI is off, capped, busy, or refused so 100% AI-off parity is guaranteed.
import { inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type CustomerPortalSuggestLocale = 'vi' | 'en';
export type CustomerPortalSuggestTopic = 'order' | 'quote' | 'retainer' | 'booking' | 'general';

export interface CustomerPortalSuggestWordsRequest {
  locale: CustomerPortalSuggestLocale;
  topics: readonly CustomerPortalSuggestTopic[];
  hasPortalUrl: boolean;
}

export interface CustomerPortalSuggestWords {
  lead: string;
  closing: string;
}

export type CustomerPortalSuggestWordsResult =
  | { kind: 'words'; words: CustomerPortalSuggestWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface CustomerPortalSuggestFacts {
  locale: CustomerPortalSuggestLocale;
  topics: readonly CustomerPortalSuggestTopic[];
  portalUrl: string | null;
}

export const CUSTOMER_PORTAL_SUGGEST_LEAD_MAX = 320;
export const CUSTOMER_PORTAL_SUGGEST_CLOSING_MAX = 220;

export const CUSTOMER_PORTAL_SUGGEST_TEMPLATE: Readonly<Record<CustomerPortalSuggestLocale, CustomerPortalSuggestWords>> = {
  vi: {
    lead: 'Dạ em gửi anh/chị đường dẫn cổng thông tin khách hàng để xem nhanh toàn bộ báo giá, đơn hàng, thanh toán VietQR, gói định kỳ và lịch hẹn ạ.',
    closing: 'Anh/chị bấm vào đường dẫn để theo dõi bất cứ lúc nào nhé. Nếu cần hỗ trợ thêm anh/chị cứ nhắn lại cho bên em ạ.',
  },
  en: {
    lead: 'Here is your customer self-service hub link where you can review your quotes, orders, payment details, retainers, and bookings in one place.',
    closing: 'Feel free to open the link anytime to check the latest updates, and let us know if we can help with anything else.',
  },
};

export function customerPortalSuggestInstructions(locale: CustomerPortalSuggestLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for an inbox reply suggesting that the customer open their self-service customer hub link: a brief polite lead-in before the link, and a brief polite closing after it.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, concise, helpful, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the verified customer portal link between your two pieces; you are given no URL, no order or quote number, no amount, no date, and no person or business name. Never write any digit, amount, date, link, email, phone number, or business/person name, and never promise a discount or claim an action was already taken.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for an inbox reply suggesting that the customer open their self-service customer hub link: a brief polite lead-in before the link, and a brief polite closing after it.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, concise, helpful, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the verified customer portal link between your two pieces; you are given no URL, no order or quote number, no amount, no date, and no person or business name. Never write any digit, amount, date, link, email, phone number, or business/person name, and never promise a discount or claim an action was already taken.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function customerPortalSuggestPrompt(request: CustomerPortalSuggestWordsRequest): string {
  const uniqueTopics = request.topics.length > 0 ? request.topics.join(', ') : 'general';
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Customer inquiry topics: ${uniqueTopics}.`,
    `Includes verified customer hub link: ${request.hasPortalUrl ? 'yes' : 'no'}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function checkCustomerPortalSuggestWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: CustomerPortalSuggestLocale = 'vi',
): CustomerPortalSuggestWordsResult {
  const clean = (value: string | undefined) => (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
  const lead = clean(output?.lead);
  const closing = clean(output?.closing);
  if (lead === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  if (Array.from(lead).length > CUSTOMER_PORTAL_SUGGEST_LEAD_MAX || Array.from(closing).length > CUSTOMER_PORTAL_SUGGEST_CLOSING_MAX) {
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

export function composeCustomerPortalSuggestion(
  facts: CustomerPortalSuggestFacts,
  words: CustomerPortalSuggestWords,
): string {
  const lines: string[] = [words.lead];
  if (facts.portalUrl) {
    lines.push('');
    lines.push(
      facts.locale === 'en'
        ? `Customer Hub: ${facts.portalUrl}`
        : `Cổng khách hàng: ${facts.portalUrl}`,
    );
  }
  lines.push('', words.closing);
  return lines.join('\n');
}

export function buildFallbackCustomerPortalSuggestion(facts: CustomerPortalSuggestFacts): string {
  return composeCustomerPortalSuggestion(facts, CUSTOMER_PORTAL_SUGGEST_TEMPLATE[facts.locale]);
}
