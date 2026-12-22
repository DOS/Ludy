// SPDX-License-Identifier: AGPL-3.0-only
// Approved minutes posted to a Slack or Microsoft Teams channel (Meetings B4, #3168, plan docs/plan/meetings-integrations.md section 5.2). An owner or admin pastes the address of a Slack Incoming
// Webhook or of a Teams Workflows webhook; the recorder of a meeting with a published result reads the exact message, picks a channel and presses "Gửi". The post is made in the recorder's own
// click: the module builds the message from the published result and stores the click (chat_post, hashes and a state) with the message in a body row that is deleted when the post settles; the
// API route seals the address and never opens it (ADR-0025); a worker job (kernel-meeting-chat) opens the sealed address with the credential broker and posts once through the egress guard. No model.
//
// The message is one structured value (ChatMessage) built by code from the published facts; the app renders it for the recorder to read, the route renders it for Slack or Teams, and the post
// log keeps a hash of it. What the channel's readers get is what the recorder read: the title, the date, the summary, the decisions and the action items (title, owner as said, date), and a link
// back that only readers of the meeting can open. Never the transcript, the audio, the video or an attendee's contact details.
import { z } from 'zod';
import { INVISIBLE_PATTERN } from './invisible-chars.ts';
import { followupClean } from './meeting-followup.ts';
import { ITEM_TITLE_MAX, ITEMS_PER_MEETING_MAX, RESULT_DECISION_MAX, RESULT_DECISIONS_MAX, RESULT_SUMMARY_MAX, zMeetingLanguage } from './meetings.ts';
import { zId } from './schemas.ts';

export const MEETING_CHAT_KINDS = ['slack', 'teams'] as const;
export type MeetingChatKind = (typeof MEETING_CHAT_KINDS)[number];
export const zMeetingChatKind = z.enum(MEETING_CHAT_KINDS);

// The binding the credential broker seals a channel's address for: (org, this provider, the channel's id).
export const MEETING_CHAT_PROVIDER = 'meeting-chat';
export const CHAT_LABEL_MAX = 200;
// The pasted address, as the browser sends it (a Teams Workflows address carries a long signature).
export const CHAT_URL_MAX = 1200;
export const CHAT_CHANNELS_MAX = 20;
// Posts a recorder makes of one meeting in a rolling 24 hours, whatever the channel (a repeat to the same channel also needs the recorder's tick).
export const CHAT_POSTS_PER_MEETING_PER_DAY = 6;
// The rendered text of a message, in characters. Slack takes more and Teams about 28 KB of card; this stays well under both [unverified, see the runbook] so a long summary is refused before any call.
export const CHAT_MESSAGE_MAX_CHARS = 12_000;
// The meeting link back attached by the API route (zChatPostCommand.link / zChatBody.link).
export const CHAT_LINK_MAX = 500;
const CHAT_TITLE_MAX = 200;
const CHAT_WHO_MAX = 200;
const CHAT_WHEN_MAX = 100;
const MAX_ARRAY_SCAN = 10_000;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const INVISIBLE_RE = new RegExp(INVISIBLE_PATTERN, 'gu');
const INVISIBLE_TEST_RE = new RegExp(INVISIBLE_PATTERN, 'u');
const VARIATION_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu;
const VARIATION_TEST_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !safeIsArray(value);
}

function readProp(target: unknown, key: string): unknown {
  if (!isRecord(target)) return undefined;
  try {
    return target[key];
  } catch {
    return undefined;
  }
}

function readString(target: unknown, key: string): string {
  const value = readProp(target, key);
  return typeof value === 'string' ? value : '';
}

function readArray(target: unknown, key: string): readonly unknown[] {
  const value = readProp(target, key);
  if (!safeIsArray(value)) return [];
  let len: number;
  try {
    len = value.length;
  } catch {
    return [];
  }
  if (typeof len !== 'number' || !Number.isFinite(len) || len <= 0) return [];
  const limit = Math.min(Math.floor(len), MAX_ARRAY_SCAN);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      out.push(value[i]);
    } catch {
      // Skip throwing element getter safely.
    }
  }
  return out;
}

function safeLang(value: unknown): 'vi' | 'en' {
  return value === 'en' ? 'en' : 'vi';
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 >= value.length || !isLowSurrogate(value.charCodeAt(i + 1))) return true;
      i += 1;
    } else if (isLowSurrogate(code)) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (isHighSurrogate(code)) {
      if (i + 1 < value.length && isLowSurrogate(value.charCodeAt(i + 1))) {
        out += value.slice(i, i + 2);
        i += 1;
      }
      continue;
    }
    if (isLowSurrogate(code)) continue;
    out += value[i] as string;
  }
  return out;
}

// Hermes-safe explicit combining-mark ranges (no Unicode property-escape regexes).
function isCombiningMarkCode(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  );
}

function isCombiningMarkChar(ch: string | undefined): boolean {
  if (ch === undefined || ch === '') return false;
  return isCombiningMarkCode(ch.codePointAt(0) ?? -1);
}

function parseIsoDay(value: unknown): { year: string; month: string; day: string; raw: string } | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DAY_RE.exec(value);
  if (match === null) return null;
  const yearStr = match[1] as string;
  const monthStr = match[2] as string;
  const dayStr = match[3] as string;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = month === 2 ? (isLeap ? 29 : 28) : month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
  if (day > daysInMonth) return null;
  return { year: yearStr, month: monthStr, day: dayStr, raw: value };
}

function isValidIsoDay(value: unknown): value is string {
  return parseIsoDay(value) !== null;
}

function cleanText(value: unknown, oneLine: boolean): string {
  if (typeof value !== 'string' || value === '') return '';
  return followupClean(value, oneLine);
}

function sanitizeChatLink(link: unknown): string {
  if (typeof link !== 'string' || link === '') return '';
  return stripLoneSurrogates(link).replace(INVISIBLE_RE, '').replace(VARIATION_RE, '').trim();
}

const zChatLink = z
  .string()
  .max(CHAT_LINK_MAX)
  .regex(/^https:\/\/\S+$/)
  .refine((v) => !INVISIBLE_TEST_RE.test(v) && !VARIATION_TEST_RE.test(v) && !hasLoneSurrogate(v), 'Link cannot contain control, BiDi, invisible, or lone surrogate characters')
  .nullable();

const zCodePointString = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max * 2)
    .refine((value) => Array.from(value).length <= max, `At most ${max} characters`);

const zChatChannelLabel = z
  .string()
  // Reject controls, BiDi, invisible chars, and lone surrogates; allow U+200D (ZWJ) inside joined emoji while still rejecting ZWJ/variation-selector-only labels below.
  .refine((v) => !INVISIBLE_TEST_RE.test(v.replace(/\u200d/g, '')) && !hasLoneSurrogate(v), 'Channel label cannot contain control, BiDi, invisible, or lone surrogate characters')
  .trim()
  .min(1)
  .max(CHAT_LABEL_MAX * 2)
  .refine((v) => Array.from(v).length <= CHAT_LABEL_MAX, `Channel label must be at most ${CHAT_LABEL_MAX} characters`)
  .refine((v) => v.replace(/\u200d/g, '').replace(VARIATION_RE, '').trim().length > 0, 'Channel label must contain visible characters');

export const zChatMessage = z.strictObject({
  v: z.literal(1),
  lang: zMeetingLanguage,
  title: zCodePointString(1, CHAT_TITLE_MAX),
  // The meeting's day in Vietnam time, yyyy-mm-dd (real Gregorian calendar date).
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => isValidIsoDay(value), 'Invalid Gregorian calendar date'),
  summary: zCodePointString(0, RESULT_SUMMARY_MAX),
  decisions: z.array(zCodePointString(1, RESULT_DECISION_MAX)).max(RESULT_DECISIONS_MAX),
  items: z
    .array(z.strictObject({ title: zCodePointString(1, ITEM_TITLE_MAX), who: zCodePointString(0, CHAT_WHO_MAX), when: zCodePointString(0, CHAT_WHEN_MAX) }))
    .max(ITEMS_PER_MEETING_MAX),
});
export type ChatMessage = z.infer<typeof zChatMessage>;

export interface ChatFacts {
  summary: string;
  decisions: readonly string[];
  items: ReadonlyArray<{ title: string; who: string; when: string }>;
}

function cut(text: string, max: number): string {
  if (max <= 0 || text === '') return '';
  const points = Array.from(text);
  if (points.length <= max) return text.trimEnd();
  let end = max;
  // Never split a combining-mark cluster or leave trailing combining marks after a cut.
  if (isCombiningMarkChar(points[end])) {
    while (end > 0 && isCombiningMarkChar(points[end - 1])) end -= 1;
    if (end > 0) end -= 1;
  }
  while (end > 0) {
    let k = end;
    while (k > 0 && isCombiningMarkChar(points[k - 1])) k -= 1;
    if (k < end && (k === 0 || (points[k - 1] ?? '').trim() === '')) {
      end = k;
      continue;
    }
    if ((points[end - 1] ?? '').trim() === '') {
      end -= 1;
      continue;
    }
    break;
  }
  return points.slice(0, end).join('').trimEnd();
}

// The message of a meeting's published facts, in the form the server stores and sends: Unicode NFKC, no format or control characters (followupClean), cut to the limits above. The same call in the module
// (to hash it) and in the app (to show it) gives the same value, so what the recorder reads is what is hashed and sent.
export function buildChatMessage(input: { lang: 'vi' | 'en'; title: string; day: string; facts: ChatFacts }): ChatMessage {
  const lang = safeLang(readProp(input, 'lang'));
  const title = cut(cleanText(readProp(input, 'title'), true), CHAT_TITLE_MAX) || '-';
  const rawDay = readString(input, 'day').trim();
  const day = isValidIsoDay(rawDay) ? rawDay : '';
  const facts = readProp(input, 'facts');
  const summary = cut(cleanText(readProp(facts, 'summary'), false), RESULT_SUMMARY_MAX);
  const decisions: string[] = [];
  for (const entry of readArray(facts, 'decisions')) {
    if (decisions.length >= RESULT_DECISIONS_MAX) break;
    if (typeof entry !== 'string') continue;
    const cleaned = cut(cleanText(entry, true), RESULT_DECISION_MAX);
    if (cleaned !== '') decisions.push(cleaned);
  }
  const items: ChatMessage['items'] = [];
  for (const entry of readArray(facts, 'items')) {
    if (items.length >= ITEMS_PER_MEETING_MAX) break;
    if (!isRecord(entry)) continue;
    const itemTitle = cut(cleanText(readProp(entry, 'title'), true), ITEM_TITLE_MAX);
    if (itemTitle === '') continue;
    items.push({
      title: itemTitle,
      who: cut(cleanText(readProp(entry, 'who'), true), CHAT_WHO_MAX),
      when: cut(cleanText(readProp(entry, 'when'), true), CHAT_WHEN_MAX),
    });
  }
  return {
    v: 1,
    lang,
    title,
    day,
    summary,
    decisions,
    items,
  };
}

const LABELS = {
  vi: { summary: 'Tóm tắt', decisions: 'Quyết định', items: 'Việc cần làm', link: 'Xem cuộc họp' },
  en: { summary: 'Summary', decisions: 'Decisions', items: 'Action items', link: 'Open the meeting' },
} as const;

export function chatMessageLabels(lang: 'vi' | 'en') {
  return LABELS[safeLang(lang)];
}

// The day as people write it in Vietnam and in English texts.
function dayText(lang: 'vi' | 'en', day: unknown): string {
  const parsed = parseIsoDay(day);
  if (parsed === null) return '';
  return safeLang(lang) === 'vi' ? `${parsed.day}/${parsed.month}/${parsed.year}` : parsed.raw;
}

export function chatItemLine(item: ChatMessage['items'][number]): string {
  const title = readString(item, 'title');
  if (title === '') return '';
  const who = readString(item, 'who');
  const when = readString(item, 'when');
  const tail = [who, when].filter((s) => s !== '').join(', ');
  return tail === '' ? title : `${title} (${tail})`;
}

// The plain text of the message, as the recorder reads it in the dialog. The link is the address a reader opens; it is not part of the hashed message.
export function chatMessageText(message: ChatMessage, link: string | null): string {
  const lang = safeLang(readProp(message, 'lang'));
  const l = LABELS[lang];
  const title = readString(message, 'title');
  const day = dayText(lang, readProp(message, 'day'));
  const summary = readString(message, 'summary');
  const decisions = readArray(message, 'decisions').filter((d): d is string => typeof d === 'string' && d !== '');
  const itemLines = readArray(message, 'items')
    .map((i) => chatItemLine(i as ChatMessage['items'][number]))
    .filter((line) => line !== '');
  const parts: string[] = [];
  if (title !== '') parts.push(title);
  if (day !== '') parts.push(day);
  if (summary !== '') {
    if (parts.length > 0) parts.push('');
    parts.push(l.summary, summary);
  }
  if (decisions.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push(l.decisions, ...decisions.map((d) => `• ${d}`));
  }
  if (itemLines.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push(l.items, ...itemLines.map((line) => `• ${line}`));
  }
  const cleanLink = sanitizeChatLink(link);
  if (cleanLink !== '') {
    if (parts.length > 0) parts.push('');
    parts.push(`${l.link}: ${cleanLink}`);
  }
  return parts.join('\n');
}

const CHAT_LINK_PLACEHOLDER = `https://${'x'.repeat(CHAT_LINK_MAX - 8)}`;

/** Whether the rendered message is too long to post (CHAT_MESSAGE_MAX_CHARS, link included as CHAT_LINK_MAX characters). */
export function chatMessageTooLong(message: ChatMessage): boolean {
  return Array.from(chatMessageText(message, CHAT_LINK_PLACEHOLDER)).length > CHAT_MESSAGE_MAX_CHARS;
}

// The bytes the hash is taken over: the message's keys in a fixed order, so the module and a test agree whatever the order of the object they hold.
export function chatMessageCanonical(message: ChatMessage): string {
  const rawV = readProp(message, 'v');
  const v = typeof rawV === 'number' && Number.isFinite(rawV) ? rawV : 1;
  const lang = safeLang(readProp(message, 'lang'));
  const title = readString(message, 'title');
  const day = readString(message, 'day');
  const summary = readString(message, 'summary');
  const decisions = readArray(message, 'decisions').filter((d): d is string => typeof d === 'string');
  const items = readArray(message, 'items')
    .filter((i) => isRecord(i))
    .map((i) => [readString(i, 'title'), readString(i, 'who'), readString(i, 'when')]);
  return JSON.stringify([v, lang, title, day, summary, decisions, items]);
}

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------
// What the browser sends to add a channel (or to paste a new address into an existing one): the address is checked and sealed by the API route, which hands the command only the envelope.
export const zChatChannelSaveCall = z.strictObject({
  id: zId.optional(),
  kind: zMeetingChatKind,
  label: zChatChannelLabel,
  url: z.string().trim().min(1).max(CHAT_URL_MAX),
});
export type ChatChannelSaveCall = z.infer<typeof zChatChannelSaveCall>;

// What the command receives: the sealed address ({keyId, envelope as base64}), never the address.
export const zChatChannelSave = z.strictObject({
  id: zId,
  kind: zMeetingChatKind,
  label: zChatChannelLabel,
  host: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$/),
  keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  envelope: z.string().min(1).max(8192),
});
export type ChatChannelSave = z.infer<typeof zChatChannelSave>;

export const zChatChannelRemove = z.strictObject({ id: zId });
export const zChatChannelRef = z.strictObject({ id: zId });

export const zChatChannel = z.strictObject({
  id: zId,
  kind: zMeetingChatKind,
  label: z.string(),
  // The address's host, for the screen ("hooks.slack.com"); the rest of the address is never shown again.
  host: z.string(),
  createdAt: z.string(),
});
export type ChatChannel = z.infer<typeof zChatChannel>;
export const zChatChannelList = z.strictObject({ channels: z.array(zChatChannel) });
export type ChatChannelList = z.infer<typeof zChatChannelList>;
export const zChatChannelSaved = z.strictObject({ id: zId, kind: zMeetingChatKind, label: z.string(), host: z.string() });
export type ChatChannelSaved = z.infer<typeof zChatChannelSaved>;
export const zChatChannelRemoved = z.strictObject({ id: zId });

// ---------------------------------------------------------------------------
// The dialog and the click
// ---------------------------------------------------------------------------

export const zChatPreviewChannel = z.strictObject({
  id: zId,
  kind: zMeetingChatKind,
  label: z.string(),
  host: z.string(),
  // How this recorder's last post of this meeting to this channel stands: none, sent, ambiguous (maybe in the channel: a repeat needs the tick), failed (nothing went out; a dropped post is one), busy (one is queued).
  last: z.enum(['none', 'sent', 'ambiguous', 'failed', 'busy']),
  lastAt: z.string().nullable(),
  // Whether a post to this channel needs the recorder's tick: an earlier post of this meeting went, may have gone, or never recorded its outcome (whatever the newest one did).
  needsTick: z.boolean(),
});
export type ChatPreviewChannel = z.infer<typeof zChatPreviewChannel>;

// The recorder's read of the exact message: the facts' key (the post is refused when the published result changed since), the structured message, the channels and the posts left today.
export const zChatPreview = z.strictObject({
  meetingId: zId,
  factsKey: z.string().regex(/^[0-9a-f]{64}$/),
  message: zChatMessage,
  tooLong: z.boolean(),
  // The address the post carries back to the meeting, as the server will write it (the API's APP_URL or PUBLIC_URL); null when the server cannot make one. The dialog shows exactly this.
  link: z.string().nullable(),
  channels: z.array(zChatPreviewChannel),
  postsLeft: z.number().int().min(0),
});
export type ChatPreview = z.infer<typeof zChatPreview>;

// What the browser sends on "Gửi": the key of what the recorder read and the tick for a repeat.
export const zChatPostCall = z.strictObject({
  meetingId: zId,
  channelId: zId,
  factsKey: z.string().regex(/^[0-9a-f]{64}$/),
  confirmRepeat: z.boolean().default(false),
});
export type ChatPostCall = z.infer<typeof zChatPostCall>;

// The command behind the click: the recorder's own (R2, it sends). The route adds the link back, which only it knows (the app's address); the command rebuilds the message from the PUBLISHED result
// itself, refuses it when the recorder read another version (STALE_CHAT), and queues it: the post leaves by the worker's job, not in this request.
export const zChatPostCommand = z.strictObject({
  meetingId: zId,
  channelId: zId,
  factsKey: z.string().regex(/^[0-9a-f]{64}$/),
  confirmRepeat: z.boolean(),
  link: zChatLink,
});
// The answer to the click: the post is queued, the worker's job sends it.
export const zChatPosted = z.strictObject({ postId: zId, state: z.literal('queued') });
export type ChatPosted = z.infer<typeof zChatPosted>;

// What the body of a queued post is: the message and the link back (the database's chat_body_ok checks the same shape).
export const zChatBody = zChatMessage.extend({
  link: zChatLink,
});
export type ChatBody = z.infer<typeof zChatBody>;

// How the recorder's newest post of a meeting to a channel stands: polled by the dialog after the click until it is no longer queued.
export const CHAT_POST_STATES = ['queued', 'sent', 'failed', 'ambiguous', 'dropped'] as const;
export const zChatStatusInput = z.strictObject({ meetingId: zId, channelId: zId });
export const zChatStatus = z.strictObject({
  state: z.enum(['none', ...CHAT_POST_STATES]),
  // A fixed code of the adapter or the worker (CHANNEL_GONE, POST_EXPIRED ...), never the service's words.
  code: z.string().nullable(),
  httpStatus: z.number().int().nullable(),
  at: z.string().nullable(),
});
export type ChatStatus = z.infer<typeof zChatStatus>;

// The worker's side: the system actor of an org reads a queued post and the sealed address of its channel, hands posts to the queue and records outcomes. Ids, states and codes only, except the
// post's body and the sealed bytes.
export const zChatPostRef = z.strictObject({ id: zId });
export const zChatTargetInput = z.strictObject({ channelId: zId });
export const zChatTarget = z.strictObject({ keyId: z.string(), envelope: z.string() });
export type ChatTarget = z.infer<typeof zChatTarget>;
export const CHAT_RECORD_OUTCOMES = ['begin', 'sent', 'retry', 'failed', 'ambiguous', 'dropped', 'expired'] as const;
export type ChatRecordOutcome = (typeof CHAT_RECORD_OUTCOMES)[number];
export const zChatRecord = z.strictObject({
  id: zId,
  outcome: z.enum(CHAT_RECORD_OUTCOMES),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  code: z
    .string()
    .regex(/^[A-Z0-9_]{1,64}$/)
    .nullable(),
});
export const zChatReseal = z.strictObject({
  channelId: zId,
  fromKeyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  fromSha256: z.string().regex(/^[0-9a-f]{64}$/),
  keyId: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/),
  envelope: z.string().min(1).max(8192),
});
// One queued post as the delivery job reads it (chat_post_get).
export interface ChatDeliveryRow {
  id: string;
  channelId: string;
  kind: MeetingChatKind;
  status: 'queued' | 'sent' | 'failed' | 'ambiguous' | 'dropped';
  body: ChatBody | null;
  attempts: number;
}

export const zChatEmpty = z.strictObject({});
