// SPDX-License-Identifier: AGPL-3.0-only
// Dy's group session waitlist seat-opening offer wording (#12628, Wave H2):
// The model writes ONLY a brief polite lead-in and closing in Vietnamese or English, told zero session facts
// (no session title, no date/time, no location, no remaining seat count, no attendee or org name).
// Code validates the words strictly (no digits, links, stealth controls, markup leaks, autonomous directives,
// or invented names) and composes exact server facts around them. Falls back deterministically to fixed
// templates when AI is off, capped, busy, or refused so 100% AI-off parity is guaranteed.
import { inventsName, saysName } from './crm-followup.ts';
import {
  hasAutonomousActionDirective,
  hasObfuscatedContactOrLink,
  hasPromptMarkupLeak,
  hasStealthControls,
} from './injection-guards.ts';
import { reminderTextProblem } from './reminder.ts';

export type GroupSessionWaitlistLocale = 'vi' | 'en';

export interface GroupSessionWaitlistOfferWordsRequest {
  locale: GroupSessionWaitlistLocale;
}

export interface GroupSessionWaitlistOfferWords {
  lead: string;
  closing: string;
}

export type GroupSessionWaitlistOfferWordsResult =
  | { kind: 'words'; words: GroupSessionWaitlistOfferWords }
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'TOO_LONG' | 'TAINTED' };

export interface GroupSessionWaitlistOfferFacts {
  locale: GroupSessionWaitlistLocale;
  sessionTitle: string;
  startsAtLabel: string;
  locationLabel: string | null;
  remainingSeats: number;
  maxAttendees: number;
  orgName: string;
}

export const GROUP_SESSION_WAITLIST_LEAD_MAX = 320;
export const GROUP_SESSION_WAITLIST_CLOSING_MAX = 220;

export const GROUP_SESSION_WAITLIST_OFFER_TEMPLATE: Readonly<Record<GroupSessionWaitlistLocale, GroupSessionWaitlistOfferWords>> = {
  vi: {
    lead: 'Dạ em xin báo tin vui: buổi học/workshop anh/chị đăng ký danh sách chờ hiện vừa có chỗ trống ạ.',
    closing: 'Nếu anh/chị muốn giữ suất tham dự này, anh/chị vui lòng phản hồi sớm email này để bên em xác nhận chỗ cho anh/chị nhé. Cảm ơn anh/chị nhiều ạ.',
  },
  en: {
    lead: 'Good news: a spot has just opened up for the group session you joined the waitlist for.',
    closing: 'Please reply to this email soon if you would like us to confirm this seat for you. Thank you.',
  },
};

export function groupSessionWaitlistOfferInstructions(locale: GroupSessionWaitlistLocale): string {
  if (locale === 'en') {
    return [
      'You are Dy, the sales coworker of a small business. Write two short plain-text pieces for a waitlist seat-opening offer email that a person will review before sending: a brief polite lead-in before the session details, and a brief polite closing after them.',
      'Write in English. Keep each piece to one or two plain sentences. Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
      'The system inserts the session title, exact date/time, location, and remaining seat count between your two pieces; you are given none of them. Never write any digit, seat count, time, date, amount, link, email, phone number, or business/person name, and never claim the seat is already confirmed or booked automatically.',
      'Answer strictly with the JSON object.',
    ].join(' ');
  }
  return [
    'You are Dy, the sales coworker of a small business in Vietnam. Write two short plain-text pieces for a waitlist seat-opening offer email that a person will review before sending: a brief polite lead-in before the session details, and a brief polite closing after them.',
    'Write in Vietnamese. Keep each piece to one or two plain sentences. Address the attendee politely as "anh/chị". Warm, concise, respectful, no pressure, no markdown, no bullet lists, no emoji, no greeting name, no signature.',
    'The system inserts the session title, exact date/time, location, and remaining seat count between your two pieces; you are given none of them. Never write any digit, seat count, time, date, amount, link, email, phone number, or business/person name, and never claim the seat is already confirmed or booked automatically.',
    'Answer strictly with the JSON object.',
  ].join(' ');
}

export function groupSessionWaitlistOfferPrompt(request: GroupSessionWaitlistOfferWordsRequest): string {
  return [
    `Language: ${request.locale === 'en' ? 'English' : 'Vietnamese'}.`,
    'Context: a waitlisted attendee is being notified that a seat just opened in an upcoming group session.',
    'Write only the lead-in and closing.',
  ].join('\n');
}

export function checkGroupSessionWaitlistOfferWords(
  names: readonly string[],
  output: { lead?: string; closing?: string } | null,
  locale: GroupSessionWaitlistLocale = 'vi',
): GroupSessionWaitlistOfferWordsResult {
  const clean = (value: string | undefined) => (value ?? '').replace(/\r\n/g, '\n').replace(/\s*\n+\s*/g, ' ').trim();
  const lead = clean(output?.lead);
  const closing = clean(output?.closing);
  if (lead === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  if (
    Array.from(lead).length > GROUP_SESSION_WAITLIST_LEAD_MAX ||
    Array.from(closing).length > GROUP_SESSION_WAITLIST_CLOSING_MAX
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

export function composeGroupSessionWaitlistOffer(
  facts: GroupSessionWaitlistOfferFacts,
  words: GroupSessionWaitlistOfferWords,
): { subject: string; body: string } {
  if (facts.locale === 'en') {
    const subject = `Spot opened: ${facts.sessionTitle} (${facts.startsAtLabel})`.slice(0, 200);
    const lines = [
      words.lead,
      '',
      `Session: ${facts.sessionTitle}`,
      `Time: ${facts.startsAtLabel}`,
      ...(facts.locationLabel ? [`Location: ${facts.locationLabel}`] : []),
      `Seats currently available: ${facts.remainingSeats}/${facts.maxAttendees}`,
      '',
      words.closing,
      '',
      facts.orgName,
    ];
    return { subject, body: lines.join('\n') };
  }
  const subject = `Có chỗ trống: ${facts.sessionTitle} (${facts.startsAtLabel})`.slice(0, 200);
  const lines = [
    words.lead,
    '',
    `Buổi học / sự kiện: ${facts.sessionTitle}`,
    `Thời gian: ${facts.startsAtLabel}`,
    ...(facts.locationLabel ? [`Địa điểm: ${facts.locationLabel}`] : []),
    `Số chỗ còn trống hiện tại: ${facts.remainingSeats}/${facts.maxAttendees}`,
    '',
    words.closing,
    '',
    facts.orgName,
  ];
  return { subject, body: lines.join('\n') };
}

export function buildFallbackGroupSessionWaitlistOffer(facts: GroupSessionWaitlistOfferFacts): { subject: string; body: string } {
  return composeGroupSessionWaitlistOffer(facts, GROUP_SESSION_WAITLIST_OFFER_TEMPLATE[facts.locale]);
}
