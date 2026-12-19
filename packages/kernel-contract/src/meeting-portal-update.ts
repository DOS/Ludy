// SPDX-License-Identifier: AGPL-3.0-only
// Contract and deterministic client portal status update draft builder for linked published project meetings (#6674, Round 4 #932).
// Pure schemas + deterministic formatter (works 100% with AI off from published minutes, decisions, and accepted action items only).
import { z } from 'zod';
import { plainLine, plainText } from './plain-line.ts';
import { zId } from './schemas.ts';

export const MEETING_PORTAL_UPDATE_TITLE_MAX = 200;
export const MEETING_PORTAL_UPDATE_BODY_MAX = 4000;
export const MEETING_PORTAL_UPDATE_PROJECTS_MAX = 10;
export const MEETING_PORTAL_UPDATE_LINKS_MAX = 50;
export const MEETING_PORTAL_UPDATE_DECISIONS_MAX = 10;
export const MEETING_PORTAL_UPDATE_ITEMS_MAX = 15;
export const MEETING_PORTAL_UPDATE_ESTIMATE = { inputTokens: 1_200, outputTokens: 450 } as const;

export const MEETING_PORTAL_UPDATE_AI_REASONS = ['off', 'paused', 'budget'] as const;
export type MeetingPortalUpdateAiReason = (typeof MEETING_PORTAL_UPDATE_AI_REASONS)[number];

export const MEETING_PORTAL_UPDATE_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'empty',
  'refused',
  'failed',
] as const;
export type MeetingPortalUpdateAiState = (typeof MEETING_PORTAL_UPDATE_AI_STATES)[number];

export const zMeetingPortalUpdateSourceInput = z.strictObject({
  meetingId: zId,
});
export type MeetingPortalUpdateSourceInput = z.infer<typeof zMeetingPortalUpdateSourceInput>;

export const zMeetingPortalUpdateLink = z.strictObject({
  portalLinkId: zId,
  label: z.string().max(120),
});
export type MeetingPortalUpdateLink = z.infer<typeof zMeetingPortalUpdateLink>;

export const zMeetingPortalUpdateProject = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  links: z.array(zMeetingPortalUpdateLink).max(MEETING_PORTAL_UPDATE_LINKS_MAX),
});
export type MeetingPortalUpdateProject = z.infer<typeof zMeetingPortalUpdateProject>;

export const zMeetingPortalUpdateDraftContent = z.strictObject({
  title: z.string().max(MEETING_PORTAL_UPDATE_TITLE_MAX),
  bodyMd: z.string().max(MEETING_PORTAL_UPDATE_BODY_MAX),
  // What the default draft left out of the minutes (#7194): the free-text summary is internal talk and is not prefilled, and a decision or an item that holds a way to reach someone or an amount is not either.
  // The person is told, and writes in what the customer should read.
  leftOut: z
    .strictObject({
      summary: z.boolean(),
      // Present (true) only when the meeting title held an amount or a way to reach someone and the heading says no title (#7249).
      title: z.literal(true).optional(),
      lines: z.number().int().min(0).max(MEETING_PORTAL_UPDATE_DECISIONS_MAX + MEETING_PORTAL_UPDATE_ITEMS_MAX),
    })
    .optional(),
});
export type MeetingPortalUpdateDraftContent = z.infer<typeof zMeetingPortalUpdateDraftContent>;

export const zMeetingPortalUpdateAiEstimate = z.strictObject({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  cost: z.string().nullable(),
});
export type MeetingPortalUpdateAiEstimate = z.infer<typeof zMeetingPortalUpdateAiEstimate>;

export const zMeetingPortalUpdateAiInfo = z.strictObject({
  enabled: z.boolean(),
  reason: z.enum(MEETING_PORTAL_UPDATE_AI_REASONS).nullable(),
  estimate: zMeetingPortalUpdateAiEstimate.nullable(),
});
export type MeetingPortalUpdateAiInfo = z.infer<typeof zMeetingPortalUpdateAiInfo>;

export const zMeetingPortalUpdateAcceptedItem = z.strictObject({
  id: zId,
  title: z.string().max(300),
  whenDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable(),
});
export type MeetingPortalUpdateAcceptedItem = z.infer<typeof zMeetingPortalUpdateAcceptedItem>;

export const zMeetingPortalUpdateMinutes = z.strictObject({
  title: z.string().max(300),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
  language: z.enum(['vi', 'en']),
  summary: z.string().max(8000),
  decisions: z.array(z.string().max(500)).max(MEETING_PORTAL_UPDATE_DECISIONS_MAX),
  items: z.array(zMeetingPortalUpdateAcceptedItem).max(MEETING_PORTAL_UPDATE_ITEMS_MAX),
});
export type MeetingPortalUpdateMinutes = z.infer<typeof zMeetingPortalUpdateMinutes>;

export const zMeetingPortalUpdateSource = z.strictObject({
  meetingId: zId,
  hasPublishedMinutes: z.boolean(),
  projects: z.array(zMeetingPortalUpdateProject).max(MEETING_PORTAL_UPDATE_PROJECTS_MAX),
  defaultDraft: zMeetingPortalUpdateDraftContent.nullable(),
  ai: zMeetingPortalUpdateAiInfo,
  minutes: zMeetingPortalUpdateMinutes.nullable(),
});
export type MeetingPortalUpdateSource = z.infer<typeof zMeetingPortalUpdateSource>;

export const zMeetingPortalUpdateDraftWithVyInput = z.strictObject({
  meetingId: zId,
  portalLinkId: zId.optional(),
  language: z.enum(['vi', 'en']).optional(),
});
export type MeetingPortalUpdateDraftWithVyInput = z.infer<typeof zMeetingPortalUpdateDraftWithVyInput>;

export const zMeetingPortalUpdateDraftWithVyResult = z.strictObject({
  ai: z.enum(MEETING_PORTAL_UPDATE_AI_STATES),
  title: z.string().max(MEETING_PORTAL_UPDATE_TITLE_MAX).nullable(),
  bodyMd: z.string().max(MEETING_PORTAL_UPDATE_BODY_MAX).nullable(),
  tainted: z.literal(true),
});
export type MeetingPortalUpdateDraftWithVyResult = z.infer<typeof zMeetingPortalUpdateDraftWithVyResult>;

export interface DeterministicPortalUpdateDraftInput {
  language: 'vi' | 'en';
  meetingTitle: string;
  meetingDate: string;
  summary: string;
  decisions: readonly string[];
  items: readonly { title: string; whenDate: string | null }[];
  // Decisions the source read already kept out because they hold a contact detail, alone or with their neighbours (#9110): they are not in `decisions`, and they count as left out so the screen still says so.
  decisionsKeptOut?: number;
}

// A way to reach someone (an address, a link, a long run of digits such as a phone number) or an amount (a figure with a currency, a percent or a scale word): a line that holds one is not copied into text a customer
// reads, because minutes of an internal meeting carry prices, discounts and contacts that were agreed for someone else. A line the team means to share is written in by the person, who sees what was left out.
const NUMBER_WORD = '(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|mấy|vài|nhiều|one|two|three|four|five|six|seven|eight|nine|ten)';
const CONTACT_OR_AMOUNT = new RegExp(
  [
    '@',
    'https?:\\/\\/',
    'www\\.',
    '[\\p{L}\\p{N}-]+\\.(?:com|vn|net|org|io|app|ly|me|co)(?![\\p{L}])',
    '\\d{6,}',
    '\\d(?:[ .\\-]?\\d){6,}',
    '\\d{1,3}(?:[.,]\\d{3})+(?!\\d)',
    '[$€₫]\\s*\\d',
    '(?<![\\p{L}])(?:usd|eur|vnd|vnđ)\\s*\\d',
    '\\d\\s*(?:%|đồng(?!\\s+ý)|dong|đ|₫|vnd|vnđ|usd|eur|k|tr|triệu|tỷ|tỉ|nghìn|ngàn|trăm|million|billion|thousand|bn|đô|dollars?|euro)(?![\\p{L}])',
    '(?<![\\p{L}])phần\\s+trăm(?![\\p{L}])',
    '(?<![\\p{L}])(?:nghìn|ngàn|million|billion|thousand)(?![\\p{L}])',
    `(?<![\\p{L}])${NUMBER_WORD}\\s+(?:triệu|tỷ|tỉ|trăm)(?![\\p{L}])`,
  ].join('|'),
  'iu',
);
// A date such as 20.10.2026, 15-10-2026 or 2026-10-15 is a date, not a phone number.
const DOTTED_DATE = /(?<![\p{N}])(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[./-]\d{1,2}[./-]\d{2,4})(?![\p{N}])/gu;

function holdsContactOrAmount(text: string): boolean {
  return CONTACT_OR_AMOUNT.test(text.normalize('NFC').replace(DOTTED_DATE, ' '));
}

function formatDayDisplay(date: string, language: 'vi' | 'en'): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!m) return plainLine(date, 20);
  const [, year, month, day] = m as unknown as [string, string, string, string];
  if (language === 'vi') return `${day}/${month}/${year}`;
  return date;
}

/**
 * Builds a deterministic, AI-off client-facing status update draft from published meeting minutes,
 * published decisions, and accepted action items (never draft minutes, internal notes, or attendees).
 */
export function buildDeterministicPortalUpdateDraft(
  input: DeterministicPortalUpdateDraftInput,
): MeetingPortalUpdateDraftContent {
  const lang = input.language;
  // The filter reads the whole title: a cut at 140 characters could land inside an amount or a contact and hide it from the filter (#7249).
  const fullTitle = plainLine(input.meetingTitle, 300);
  const cleanTitle = [...fullTitle].slice(0, 140).join('').trim();
  const dateDisplay = formatDayDisplay(input.meetingDate, lang);

  // The meeting title is text a customer reads in the heading, so it passes the same filter as the lines (#7249): one that holds a contact or an amount gives the neutral heading and is reported.
  const titleLeftOut = fullTitle !== '' && holdsContactOrAmount(fullTitle);
  const headingTitle = titleLeftOut ? '' : cleanTitle;

  const rawHeading =
    lang === 'vi'
      ? headingTitle
        ? `Cập nhật sau cuộc họp: ${headingTitle} (${dateDisplay})`
        : `Cập nhật tiến độ cuộc họp (${dateDisplay})`
      : headingTitle
        ? `Meeting status update: ${headingTitle} (${dateDisplay})`
        : `Project meeting update (${dateDisplay})`;
  const title = plainLine(rawHeading, MEETING_PORTAL_UPDATE_TITLE_MAX);

  const sections: string[] = [];
  // The free-text summary is the team's own account of the talk and is not prefilled (#7194); only what the meeting decided and the accepted items go in, and only when they hold no contact or amount.
  const summaryLeftOut = plainText(input.summary, 2400).text !== '';
  let linesLeftOut = Math.max(0, Math.floor(input.decisionsKeptOut ?? 0));
  const shareable = (text: string): boolean => {
    if (!holdsContactOrAmount(text)) return true;
    linesLeftOut += 1;
    return false;
  };

  const decisions = input.decisions
    .slice(0, MEETING_PORTAL_UPDATE_DECISIONS_MAX)
    .map((d) => plainLine(d, 300))
    .filter(Boolean)
    .filter(shareable);
  if (decisions.length > 0) {
    const header = lang === 'vi' ? 'Các nội dung đã thống nhất:' : 'Agreed decisions:';
    sections.push([header, ...decisions.map((d) => `- ${d}`)].join('\n'));
  }

  const items = input.items
    .slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX)
    .map((item) => {
      const text = plainLine(item.title, 260);
      if (!text || !shareable(text)) return '';
      if (item.whenDate) {
        const due = formatDayDisplay(item.whenDate, lang);
        return lang === 'vi' ? `- ${text} (dự kiến ${due})` : `- ${text} (target ${due})`;
      }
      return `- ${text}`;
    })
    .filter(Boolean);
  if (items.length > 0) {
    const header = lang === 'vi' ? 'Các bước tiếp theo:' : 'Next deliverables:';
    sections.push([header, ...items].join('\n'));
  }

  const rawBody = sections.join('\n\n').trim();
  const bodyPoints = [...rawBody];
  const bodyMd =
    bodyPoints.length <= MEETING_PORTAL_UPDATE_BODY_MAX
      ? rawBody
      : bodyPoints.slice(0, MEETING_PORTAL_UPDATE_BODY_MAX).join('').trim();

  return { title, bodyMd, leftOut: { summary: summaryLeftOut, ...(titleLeftOut ? { title: true as const } : {}), lines: Math.min(linesLeftOut, MEETING_PORTAL_UPDATE_DECISIONS_MAX + MEETING_PORTAL_UPDATE_ITEMS_MAX) } };
}
