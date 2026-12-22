// SPDX-License-Identifier: AGPL-3.0-only
// The only builder of the minutes text that "Gửi qua Zalo" puts into a customer's Zalo thread (meetings integrations B5, issue #3169, plan docs/plan/meetings-integrations.md 5.3).
// It is pure code: no model takes part, and nothing is sent from here. The text lands in the reply box of Hộp thư, where the recorder reads it, edits it and presses Hộp thư's own
// Send button. Only what the recorder ticked from the PUBLISHED result goes in: a title line, the summary (only when ticked, off by default), the ticked decisions and the ticked
// action items with their dates. An action item's owner is never included (the owners are the business's own staff), and neither is a transcript, audio or any attendee detail:
// the input type has no field for them, so no caller can pass one.
import { CONVERSATION_PROVIDER_RULES, hasNamePlaceholder } from './conversations.ts';

// The fallback only keeps the type total (the rules table is indexed by provider name); the table has the `zalo_oa` entry, and a test pins that.
const ZALO_FALLBACK_MAX = 2000;

// What the Zalo reply may hold at most: the `zalo_oa` rule of the conversation core, so the Zalo live check's correction of the limit reaches this builder. Counted as the send command counts it: on the trimmed text.
export const MEETING_ZALO_DRAFT_MAX: number = CONVERSATION_PROVIDER_RULES.zalo_oa?.replyMax ?? ZALO_FALLBACK_MAX;

// The fixed words around the ticked lines, supplied by the screen's own translation so the draft speaks the language of the business.
export interface MeetingZaloLabels {
  // The first line, with the meeting's title put in by the builder: `heading(title)`.
  heading: (title: string) => string;
  summary: string;
  decisions: string;
  items: string;
  // "(hạn 31/12/2026)": `due(date)` with the date already written day/month/year; the builder puts one space before it.
  due: (date: string) => string;
}

export interface MeetingZaloInput {
  title: string;
  // The published summary and the recorder's choice to put it in (off by default).
  summary: string | null;
  includeSummary: boolean;
  // The published decisions and action items; `ticked*` are the indexes the recorder ticked.
  decisions: readonly string[];
  tickedDecisions: readonly number[];
  items: readonly { title: string; whenDate: string | null }[];
  tickedItems: readonly number[];
  labels: MeetingZaloLabels;
  // The channel's limit; the Zalo one when absent.
  max?: number;
}

export interface MeetingZaloDraft {
  text: string;
  // Whether anything was ticked at all (a title alone is not a message).
  hasLines: boolean;
  // The length the send command will count, and whether it is within the limit. A text over the limit is never cut: the screen tells the recorder to untick a line.
  length: number;
  fits: boolean;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isControlCodePoint(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

// Hermes-safe code-point classifier (no \p{...} regexes): strips lone UTF-16 surrogates, Unicode Tags (U+E0000..U+E007F),
// U+FFFD, invisible fillers (CGJ, Hangul fillers, Mongolian vowel separator, Braille blank, interlinear annotations),
// and all Unicode Format (Cf) code points (BiDi controls, zero-width chars, soft hyphen, BOM, script format controls).
function isStrippedCodePoint(code: number): boolean {
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code >= 0xe0000 && code <= 0xe007f) return true;
  if (code === 0xfffd) return true;
  if (
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x180e ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb)
  ) {
    return true;
  }
  return (
    code === 0x00ad ||
    (code >= 0x0600 && code <= 0x0605) ||
    code === 0x061c ||
    code === 0x06dd ||
    code === 0x070f ||
    code === 0x0890 ||
    code === 0x0891 ||
    code === 0x08e2 ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    code === 0x110bd ||
    code === 0x110cd ||
    (code >= 0x13430 && code <= 0x1343f) ||
    (code >= 0x1bca0 && code <= 0x1bca3) ||
    (code >= 0x1d173 && code <= 0x1d17a)
  );
}

// Strip invisible/format/surrogate/tag chars first so Vietnamese NFD combining marks compose cleanly into NFC without
// splitting words; replace C0/C1 controls (except \n when keeping paragraphs) and braces {/} with a space before NFC.
function cleanText(text: unknown, keepNewlines: boolean): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const source = keepNewlines ? text.replace(/\r\n?/gu, '\n') : text;
  let out = '';
  for (const ch of source) {
    const code = ch.codePointAt(0) ?? 0;
    if (isStrippedCodePoint(code)) continue;
    if (keepNewlines && code === 0x0a) {
      out += '\n';
      continue;
    }
    if (isControlCodePoint(code) || code === 0x7b || code === 0x7d) {
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out.normalize('NFC');
}

// One line of someone else's words: control and invisible characters and braces gone (a brace could write the contact-name placeholder that the send command refuses), one
// line, single spaces. Strip invisibles before NFC so decomposed Vietnamese diacritics stay attached.
function oneLine(text: unknown): string {
  return cleanText(text, false).replace(/\s+/gu, ' ').trim();
}

// The summary keeps its paragraphs: at most one blank line between two, no control or invisible character, no brace.
function paragraphs(text: unknown): string {
  return cleanText(text, true)
    .replace(/[^\S\n]+/gu, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

// "2026-12-31" as "31/12/2026", or null for anything that is not a real Gregorian calendar day (year >= 100).
function dayText(date: unknown): string | null {
  if (typeof date !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!m) return null;
  const [, y, mo, d] = m;
  if (!y || !mo || !d) return null;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day ? `${d}/${mo}/${y}` : null;
}

function resolveMax(raw: unknown, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const floored = Math.floor(raw);
  return floored > 0 ? floored : fallback;
}

function emptyDraft(): MeetingZaloDraft {
  return { text: '', hasLines: false, length: 0, fits: true };
}

function invokeLabel(call: () => unknown): string | null {
  try {
    const out = call();
    return typeof out === 'string' ? oneLine(out) : null;
  } catch {
    return null;
  }
}

const valid = (ticked: unknown, length: number): number[] => {
  if (!Array.isArray(ticked) || length <= 0) return [];
  return [...new Set(ticked)].filter((i): i is number => typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < length).sort((a, b) => a - b);
};

export function buildMeetingZaloDraft(input: MeetingZaloInput): MeetingZaloDraft {
  if (!isObject(input) || !isObject(input.labels)) return emptyDraft();
  const { labels } = input;
  const max = resolveMax(input.max, MEETING_ZALO_DRAFT_MAX);
  const blocks: string[] = [];
  const title = oneLine(input.title);
  const heading = invokeLabel(() => (typeof labels.heading === 'function' ? labels.heading(title) : null));
  if (heading === null) return emptyDraft();
  if (heading !== '') blocks.push(heading);

  let hasLines = false;
  const summary = input.includeSummary === true ? paragraphs(input.summary) : '';
  if (summary !== '') {
    hasLines = true;
    const summaryLabel = oneLine(labels.summary);
    blocks.push(summaryLabel === '' ? summary : `${summaryLabel}\n${summary}`);
  }
  const rawDecisions: readonly unknown[] = Array.isArray(input.decisions) ? input.decisions : [];
  const decisions = valid(input.tickedDecisions, rawDecisions.length)
    .map((i) => oneLine(rawDecisions[i]))
    .filter((d) => d !== '');
  if (decisions.length > 0) {
    hasLines = true;
    const decisionsLabel = oneLine(labels.decisions);
    const decisionLines = decisions.map((d) => `- ${d}`);
    blocks.push((decisionsLabel === '' ? decisionLines : [decisionsLabel, ...decisionLines]).join('\n'));
  }
  const rawItems: readonly unknown[] = Array.isArray(input.items) ? input.items : [];
  const items: string[] = [];
  for (const i of valid(input.tickedItems, rawItems.length)) {
    const item = rawItems[i];
    if (!isRecord(item)) continue;
    const text = oneLine(item.title);
    if (text === '') continue;
    const day = dayText(item.whenDate);
    if (day === null) {
      items.push(`- ${text}`);
      continue;
    }
    const due = invokeLabel(() => (typeof labels.due === 'function' ? labels.due(day) : null));
    if (due === null) return emptyDraft();
    items.push(due === '' ? `- ${text}` : `- ${text} ${due}`);
  }
  if (items.length > 0) {
    hasLines = true;
    const itemsLabel = oneLine(labels.items);
    blocks.push((itemsLabel === '' ? items : [itemsLabel, ...items]).join('\n'));
  }
  // A title with nothing under it is not a message: the screen leaves the box alone.
  const text = hasLines ? blocks.join('\n\n').trim() : '';
  // The send command refuses a reply that still holds the name placeholder; the braces are gone, so this holds, and the check keeps it that way if a label ever changes.
  if (!hasLines || text === '' || hasNamePlaceholder(text)) return emptyDraft();
  return { text, hasLines: true, length: text.length, fits: text.length <= max };
}
