// SPDX-License-Identifier: AGPL-3.0-only
// Dy's renewal check-in wording for recurring CRM retainers (#12304, Wave E2).
// Code composes the greeting, the retainer title, the cadence, the renewal date, and the verified renewal quote total
// (formatted from decimal string via @ludy/l10n-vn, never a JS number). The model writes only the short Vietnamese
// lead-in and closing, and is told zero PII, names, amounts, dates, or links. Any word failing deterministic checks
// (figures, links, names, length, empty) is refused whole and replaced by RETAINER_RENEWAL_TEMPLATE (100% AI-off parity).
import { draftFiguresOutside, draftLinksOutside } from './conversation.ts';
import { crmFollowupAmount, inventsName, saysName } from './crm-followup.ts';
import { reminderTextProblem } from './reminder.ts';

export type RetainerRenewalCadence = 'monthly' | 'quarterly' | 'annual';

export interface RetainerRenewalWordsRequest {
  cadence: RetainerRenewalCadence;
}

export interface RetainerRenewalWords {
  lead: string;
  closing: string;
}

export type RetainerRenewalWordsResult =
  | { kind: 'words'; words: RetainerRenewalWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' };

export const RETAINER_RENEWAL_LEAD_MAX = 400;
export const RETAINER_RENEWAL_CLOSING_MAX = 250;

export interface RetainerRenewalFacts {
  contactName: string;
  retainerTitle: string;
  cadence: RetainerRenewalCadence;
  /** Renewal date as YYYY-MM-DD. */
  renewalDate: string;
  /** Verified decimal string total of the drafted renewal quote. */
  total: string;
  currency?: string | undefined;
}

const cut = (value: string, max: number): string => Array.from(value.trim()).slice(0, max).join('');
const oneLine = (value: string, max: number): string =>
  cut(value, max)
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .trim();

const CADENCE_PROMPT: Readonly<Record<RetainerRenewalCadence, string>> = {
  monthly: 'a monthly recurring service retainer approaching its upcoming renewal cycle',
  quarterly: 'a quarterly recurring service retainer approaching its upcoming renewal cycle',
  annual: 'an annual recurring service retainer approaching its upcoming renewal cycle',
};

const CADENCE_VI: Readonly<Record<RetainerRenewalCadence, string>> = {
  monthly: 'hàng tháng',
  quarterly: 'hàng quý',
  annual: 'hàng năm',
};

export function retainerRenewalInstructions(): string {
  return [
    'You are the sales coworker of a small business in Vietnam. You write two short pieces of a polite renewal check-in message that a person will review, approve, and share with a returning customer: the lead-in before the renewal summary, and the closing after it.',
    'Write in Vietnamese. Be warm, brief, and respectful, as a small business writes to a returning client: the lead-in is one or two plain sentences, the closing one or two. Address the customer as "anh/chị". No markdown, no headings, no lists, no emoji, no greeting, and no signature (both are added separately), and do not pressure the customer.',
    'The customer name, service package title, renewal date, and quoted amount are added by the system around your words, and you are told none of them. Refer to the renewal only as "kỳ gia hạn sắp tới" and to the details as "thông tin bên dưới". Never write any digit, any amount, any date, any number of days or months, any name of a person or business, any link, any email address, or any phone number, and never promise a discount, price, or delivery date.',
  ].join(' ');
}

export function retainerRenewalPrompt(request: RetainerRenewalWordsRequest): string {
  return `What the message is about: ${CADENCE_PROMPT[request.cadence]}.\n\nWrite the lead-in and the closing.`;
}

export const RETAINER_RENEWAL_TEMPLATE: Readonly<Record<RetainerRenewalCadence, RetainerRenewalWords>> = {
  monthly: {
    lead: 'Cảm ơn anh/chị đã đồng hành cùng bên mình trong thời gian qua. Kỳ gia hạn sắp tới đang đến gần nên bên mình chuẩn bị sẵn dự thảo báo giá để anh/chị tiện xem trước.',
    closing: 'Nếu cần điều chỉnh phạm vi công việc hoặc hạng mục cho kỳ mới, anh/chị cứ nhắn lại cho bên mình nhé. Cảm ơn anh/chị.',
  },
  quarterly: {
    lead: 'Cảm ơn anh/chị đã tin tưởng hợp tác cùng bên mình trong quý vừa qua. Bên mình xin gửi trước thông tin kỳ gia hạn sắp tới để anh/chị thuận tiện rà soát.',
    closing: 'Nếu anh/chị muốn bổ sung hoặc điều chỉnh nội dung dịch vụ cho kỳ mới, cứ cho bên mình biết nhé. Cảm ơn anh/chị.',
  },
  annual: {
    lead: 'Cảm ơn anh/chị đã đồng hành cùng bên mình suốt thời gian qua. Kỳ gia hạn sắp tới đang đến gần nên bên mình chuẩn bị trước thông tin báo giá để hai bên tiện trao đổi.',
    closing: 'Anh/chị xem qua và cho bên mình biết nếu cần cập nhật hạng mục cho giai đoạn mới nhé. Cảm ơn anh/chị.',
  },
};

const dateVi = (day: string): string => {
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}`;
};

/** Composes the full Vietnamese check-in draft from deterministic facts and checked words. Pure. */
export function composeRetainerRenewalCheckin(facts: RetainerRenewalFacts, words: RetainerRenewalWords): string {
  const contact = oneLine(facts.contactName, 100) || 'anh/chị';
  const title = oneLine(facts.retainerTitle, 120);
  const formattedTotal = crmFollowupAmount(facts.total, facts.currency);
  const summary = `Kỳ gia hạn ${CADENCE_VI[facts.cadence]} cho "${title}" đến ngày ${dateVi(facts.renewalDate)}, giá trị dự kiến ${formattedTotal}.`;
  return [`Chào ${contact},`, '', words.lead, '', summary, '', words.closing].join('\n');
}

/** Validates model-written lead-in and closing against zero-figure, zero-link, zero-name, and length rules. Pure. */
export function checkRetainerRenewalWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
): RetainerRenewalWordsResult {
  if (/\0/.test(output?.lead ?? '') || /\0/.test(output?.closing ?? '')) return { kind: 'none', code: 'EMPTY' };
  const clean = (value: string | undefined) => (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
  const lead = clean(output?.lead);
  const closing = clean(output?.closing);
  if (lead === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  if (Array.from(lead).length > RETAINER_RENEWAL_LEAD_MAX || Array.from(closing).length > RETAINER_RENEWAL_CLOSING_MAX) {
    return { kind: 'none', code: 'TOO_LONG' };
  }
  const problem = reminderTextProblem(lead, '') ?? reminderTextProblem(closing, '');
  if (problem) return { kind: 'none', code: problem };
  if (saysName(lead, names) || saysName(closing, names) || inventsName(lead) || inventsName(closing)) {
    return { kind: 'none', code: 'NAME' };
  }
  return { kind: 'words', words: { lead, closing } };
}

export type RetainerRenewalDraftProblem = 'MISMATCH' | 'FIGURES' | 'LINK' | 'MISSING_TOTAL';

/** Re-verifies the composed check-in draft against deterministic facts. Returns null when valid. */
export function checkRetainerRenewalDraft(
  facts: RetainerRenewalFacts,
  words: RetainerRenewalWords,
  text: string,
): RetainerRenewalDraftProblem | null {
  const formattedTotal = crmFollowupAmount(facts.total, facts.currency);
  const trusted = [facts.contactName, facts.retainerTitle, formattedTotal, dateVi(facts.renewalDate)];
  if (draftFiguresOutside(text, trusted).length > 0) return 'FIGURES';
  if (draftLinksOutside(text, [facts.contactName, facts.retainerTitle]).length > 0) return 'LINK';
  if (!text.includes(formattedTotal)) return 'MISSING_TOTAL';
  if (text !== composeRetainerRenewalCheckin(facts, words)) return 'MISMATCH';
  return null;
}

export interface RetainerRenewalCheckinDraft {
  text: string;
  aiWords: boolean;
}

/** Builds the check-in draft using verified model words when available, otherwise deterministic Vietnamese template. Pure. */
export function buildRetainerRenewalCheckin(
  facts: RetainerRenewalFacts,
  words: RetainerRenewalWords | null,
): RetainerRenewalCheckinDraft {
  const fixed = RETAINER_RENEWAL_TEMPLATE[facts.cadence];
  if (words) {
    const text = composeRetainerRenewalCheckin(facts, words);
    if (checkRetainerRenewalDraft(facts, words, text) === null) return { text, aiWords: true };
  }
  return { text: composeRetainerRenewalCheckin(facts, fixed), aiWords: false };
}
