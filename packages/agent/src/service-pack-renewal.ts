// SPDX-License-Identifier: AGPL-3.0-only
// Dy's service pack renewal reminder wording (#12506, Wave G2):
// The model writes ONLY a brief polite lead-in and closing in Vietnamese or English, told zero pack facts
// (no pack name, no remaining/total session counts, no price, no expiry date, no customer or org name).
// Code validates the words strictly (no digits, links, stealth controls, markup leaks, autonomous directives,
// or invented names) and composes exact session balance and expiry date around them. Falls back deterministically
// to fixed templates when AI is off, capped, busy, or refused so 100% AI-off parity is guaranteed.
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type ServicePackRenewalLocale = 'vi' | 'en';
export type ServicePackAttentionReason = 'low_sessions' | 'expiring_soon' | 'both';

export interface ServicePackRenewalWordsRequest {
  locale: ServicePackRenewalLocale;
  attentionReason: ServicePackAttentionReason | null;
}

export interface ServicePackRenewalWords {
  lead: string;
  closing: string;
}

export type ServicePackRenewalWordsResult =
  | { kind: 'words'; words: ServicePackRenewalWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface ServicePackRenewalFacts {
  locale: ServicePackRenewalLocale;
  packName: string;
  remainingSessions: number;
  totalSessions: number;
  price: string;
  currency: string;
  expiresOnLabel: string | null;
  orgName: string;
}

export const SERVICE_PACK_RENEWAL_LEAD_MAX = 320;
export const SERVICE_PACK_RENEWAL_CLOSING_MAX = 220;

export const SERVICE_PACK_RENEWAL_TEMPLATE: Readonly<Record<ServicePackRenewalLocale, ServicePackRenewalWords>> = {
  vi: {
    lead: 'Dạ em xin gửi anh/chị thông tin cập nhật về số buổi còn lại của gói dịch vụ hiện tại ạ.',
    closing: 'Nếu anh/chị muốn gia hạn gói để giữ lịch liên tục, anh/chị chỉ cần phản hồi email này để bên em hỗ trợ ngay nhé. Cảm ơn anh/chị nhiều ạ.',
  },
  en: {
    lead: 'Here is a quick update on the remaining balance of your current service package.',
    closing: 'Reply to this email whenever you would like to renew your package and keep your schedule uninterrupted. Thank you.',
  },
};

export function servicePackRenewalInstructions(locale: ServicePackRenewalLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a prepaid service package renewal reminder email that a person will review before sending: a brief polite lead-in before the package balance facts, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the package name, exact remaining and total sessions, price, and expiry date between your two pieces; you are given none of them. Never write any digit, session count, amount, date, link, email, phone number, or business/person name, and never promise a discount or claim renewal is already processed.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a prepaid service package renewal reminder email that a person will review before sending: a brief polite lead-in before the package balance facts, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the customer politely as "anh/chị". Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the package name, exact remaining and total sessions, price, and expiry date between your two pieces; you are given none of them. Never write any digit, session count, amount, date, link, email, phone number, or business/person name, and never promise a discount or claim renewal is already processed.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function servicePackRenewalPrompt(request: ServicePackRenewalWordsRequest): string {
  const reasonLabel =
    request.attentionReason === 'both'
      ? 'low remaining sessions and expiring soon'
      : request.attentionReason === 'low_sessions'
        ? 'low remaining sessions'
        : request.attentionReason === 'expiring_soon'
          ? 'expiring soon'
          : 'general package balance update';
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    `Context: ${reasonLabel}.`,
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function checkServicePackRenewalWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: ServicePackRenewalLocale = 'vi',
): ServicePackRenewalWordsResult {
  const clean = (value: string | undefined) => (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
  const lead = clean(output?.lead);
  const closing = clean(output?.closing);
  if (lead === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  if (
    Array.from(lead).length > SERVICE_PACK_RENEWAL_LEAD_MAX ||
    Array.from(closing).length > SERVICE_PACK_RENEWAL_CLOSING_MAX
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

function formatRenewalPrice(amount: string, currency: string, locale: ServicePackRenewalLocale): string {
  if (locale === 'en') {
    const [intPart = '0', decPart] = amount.trim().split('.');
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return decPart ? `${grouped}.${decPart} ${currency}` : `${grouped} ${currency}`;
  }
  return crmFollowupAmount(amount, currency);
}

export function composeServicePackRenewal(
  facts: ServicePackRenewalFacts,
  words: ServicePackRenewalWords,
): { subject: string; body: string } {
  const trimmedPrice = facts.price.trim();
  const showPrice = trimmedPrice !== '' && !/^0+(?:\.0+)?$/.test(trimmedPrice);
  const priceText = showPrice ? formatRenewalPrice(facts.price, facts.currency, facts.locale) : null;
  if (facts.locale === 'en') {
    const subject = `Renewal update: ${facts.packName} (${facts.remainingSessions}/${facts.totalSessions} sessions left)`.slice(0, 200);
    const lines = [
      words.lead,
      '',
      `Package: ${facts.packName}`,
      `Remaining sessions: ${facts.remainingSessions}/${facts.totalSessions}`,
      ...(facts.expiresOnLabel ? [`Expiry date: ${facts.expiresOnLabel}`] : ['Expiry date: No expiry']),
      ...(priceText ? [`Package price: ${priceText}`] : []),
      '',
      words.closing,
      '',
      facts.orgName,
    ];
    return { subject, body: lines.join('\n') };
  }
  const subject = `Nhắc gia hạn gói ${facts.packName} (còn ${facts.remainingSessions}/${facts.totalSessions} buổi)`.slice(0, 200);
  const lines = [
    words.lead,
    '',
    `Gói dịch vụ: ${facts.packName}`,
    `Số buổi còn lại: ${facts.remainingSessions}/${facts.totalSessions} buổi`,
    ...(facts.expiresOnLabel ? [`Ngày hết hạn: ${facts.expiresOnLabel}`] : ['Ngày hết hạn: Không giới hạn']),
    ...(priceText ? [`Giá gói tham khảo: ${priceText}`] : []),
    '',
    words.closing,
    '',
    facts.orgName,
  ];
  return { subject, body: lines.join('\n') };
}

export function buildFallbackServicePackRenewal(facts: ServicePackRenewalFacts): { subject: string; body: string } {
  return composeServicePackRenewal(facts, SERVICE_PACK_RENEWAL_TEMPLATE[facts.locale]);
}
