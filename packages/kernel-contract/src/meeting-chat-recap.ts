// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt cho nhóm chat" (#8896, ADR-0049): a short recap of the PUBLISHED decisions and action items of a meeting, to copy into a Zalo or Messenger group. Ludy sends nothing.
// `status` is the button: whether there is something to recap, the code-built list (decisions, then "• title (owner, date)"; it works with AI off) and whether the caller's own Vy may be asked.
// `write` is the click that has the caller's own Vy word the recap; lines that fail the code checks (a date, a figure, a name or a contact the cited text does not hold) never reach the
// reader: the whole answer falls back to the code-built list. Nothing is stored (member_vy_result keeps counts only).
import { z } from 'zod';
import { holdsContactDetail } from './contact-detail.ts';
import { hermesLine } from './hermes-line.ts';
import { zBriefStatus } from './meeting-brief.ts';
import { zId } from './schemas.ts';

export const CHAT_RECAP_LINES_MAX = 6;
export const CHAT_RECAP_SHORT_LINES_MAX = 3;
export const CHAT_RECAP_LINE_MAX = 250;
// What the model reads at most: the newest decisions and items of one meeting, so one call stays small.
export const CHAT_RECAP_DECISIONS_MAX = 40;
export const CHAT_RECAP_ITEMS_MAX = 60;
export const CHAT_RECAP_ESTIMATE = { inputTokens: 1_500, outputTokens: 300 } as const;

export const zChatRecapInput = z.strictObject({
  meetingId: zId,
  // "Ngắn hơn": ask for the shorter recap (at most CHAT_RECAP_SHORT_LINES_MAX lines).
  shorter: z.boolean().optional(),
});
export type ChatRecapInput = z.infer<typeof zChatRecapInput>;

export const zChatRecapStatus = z.strictObject({
  meetingId: zId,
  // False when there is nothing to show: not published, redacted, or no decision and no item left after the contact rule.
  ready: z.boolean(),
  notReadyReason: z.enum(['not_published', 'redacted', 'empty']).nullable(),
  // The code-built recap, full and short (what the dialog shows with AI off, and what an answer that fails a check falls back to).
  lines: z.array(z.string().min(1).max(CHAT_RECAP_LINE_MAX)).max(CHAT_RECAP_LINES_MAX),
  shortLines: z.array(z.string().min(1).max(CHAT_RECAP_LINE_MAX)).max(CHAT_RECAP_SHORT_LINES_MAX),
  // How many decisions and items the recap draws from (more than the lines when the recap is cut at its cap).
  total: z.number().int().min(0).max(1000),
  // Whether the caller's own Vy may be asked now, and if not why. The code-built list is shown either way.
  available: z.boolean(),
  reason: z.enum(['off', 'forbidden', 'paused', 'budget']).nullable(),
  estimate: zBriefStatus.shape.estimate,
});
export type ChatRecapStatus = z.infer<typeof zChatRecapStatus>;

export const zChatRecapAnswer = z.strictObject({
  // written: Vy's lines, all checked. fallback: the code-built list (a check failed, the model failed or timed out). none: nothing to recap.
  state: z.enum(['written', 'fallback', 'none']),
  errorCode: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
    .nullable(),
  lines: z.array(z.string().min(1).max(CHAT_RECAP_LINE_MAX)).max(CHAT_RECAP_LINES_MAX),
  total: z.number().int().min(0).max(1000),
  dropped: z.number().int().min(0).max(1000),
});
export type ChatRecapAnswer = z.infer<typeof zChatRecapAnswer>;

// The published text for the recap prompt, read by code as the caller (no summary, no transcript, no draft, no notes, no meeting title).
export const zChatRecapFacts = z.strictObject({
  meetingId: zId,
  language: z.enum(['vi', 'en']),
  decisions: z.array(z.string()),
  items: z.array(z.strictObject({ id: zId, title: z.string(), who: z.string(), when: z.string() })),
});
export type ChatRecapFacts = z.infer<typeof zChatRecapFacts>;

export const zChatRecapStarted = z.strictObject({
  meetingId: zId,
  runId: zId,
});

// Cut to `max` UTF-16 units, the unit `z.string().max` counts, without splitting a surrogate pair.
const cutLine = (text: string, max: number): string => {
  if (!Number.isFinite(max) || max < 1) return '';
  if (text.length <= max) return text;
  let end = Math.floor(max) - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
};
// A way to reach someone can hide behind an invisible character or full-width digits, so the text is judged as written, as cleaned, and in the NFKC form of each.
const hidesContact = (raw: string): boolean => {
  const clean = hermesLine(raw);
  return [raw, clean, raw.normalize('NFKC'), clean.normalize('NFKC')].some((form) => holdsContactDetail(form));
};
const asText = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The code-built recap: the decisions first, then each action item as "• title (owner, date)", at most CHAT_RECAP_LINES_MAX lines (CHAT_RECAP_SHORT_LINES_MAX when `shorter`), each one line.
 * It states only what the published rows hold, so it needs no AI and no check: it is what the dialog shows with AI off and what a Vy answer that fails a check falls back to. `total` is how many
 * decisions and items it draws from, so the dialog can say when the recap was cut. The caller passes only rows that passed the contact rule (the facts query leaves out the rest).
 */
export function chatRecapLines(facts: Pick<ChatRecapFacts, 'decisions' | 'items'>, shorter: boolean): { lines: string[]; total: number } {
  const all: string[] = [];
  const decisions: unknown[] = Array.isArray(facts?.decisions) ? facts.decisions : [];
  const items: unknown[] = Array.isArray(facts?.items) ? facts.items : [];
  // Each source field is checked before it is joined, and the line once more as it is built: a phone number split by any separator or invisible character is seen here even if the source filter
  // missed it, and a line that fails is left out (not the whole list).
  const keep = (line: string): void => {
    if (!hidesContact(line)) all.push(line);
  };
  for (const decision of decisions) {
    const raw = asText(decision);
    const text = hermesLine(raw);
    if (text !== '' && !hidesContact(raw)) keep(`• ${cutLine(text, CHAT_RECAP_LINE_MAX - 2)}`);
  }
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const fields = item as { title?: unknown; who?: unknown; when?: unknown };
    const raws = [asText(fields.title), asText(fields.who), asText(fields.when)];
    const [title = '', ...rest] = raws.map((raw) => hermesLine(raw));
    if (title === '' || raws.some(hidesContact)) continue;
    const detail = rest.filter((part) => part !== '').join(', ');
    keep(cutLine(detail === '' ? `• ${title}` : `• ${title} (${detail})`, CHAT_RECAP_LINE_MAX));
  }
  return { lines: all.slice(0, shorter === true ? CHAT_RECAP_SHORT_LINES_MAX : CHAT_RECAP_LINES_MAX), total: all.length };
}
