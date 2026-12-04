// SPDX-License-Identifier: AGPL-3.0-only
// The meetings coworker's wording of a reminder for an overdue action item (#6055 step 2, docs/plan/meetings.md row L37). "Soạn nhắc việc" puts a short message into the customer's reply box in Hộp thư: a
// greeting, ONE line built by code from the item's title and due day, and a closing. The model writes only the greeting and the closing and is told nothing of the meeting or the business: not the item's
// title or day, a name, an amount or a word anyone said. It sees the language and how late the work is as a coarse bucket ("a few days", "about a week", "weeks"), never a count of days.
//
// What the checks after the call keep out, whatever the model wrote (they do not trust the instructions, and the output is tainted until the person has read it): any figure (a digit, an amount, a
// date), any link or address (the checks of the payment reminder's, with no allowance), a name (a capitalised word that does not start a sentence, as the CRM follow-up refuses), a brace (the placeholder
// of the reply box is not the model's to write), a line break (one line each, so no line of the message is made by the model), an empty text and a text over its length. A text that fails is no text:
// the caller keeps the screen's fixed words and nothing is cut or repaired. Nothing is sent here: the person reads the message in the box, edits it and presses Send.
import { reminderTextProblem } from './reminder.ts';

export type MeetingReminderLate = 'days' | 'week' | 'weeks';

export interface MeetingReminderWordsRequest {
  language: 'vi' | 'en';
  late: MeetingReminderLate;
}

export interface MeetingReminderWords {
  greeting: string;
  closing: string;
}

export type MeetingReminderWordsResult =
  | { kind: 'words'; words: MeetingReminderWords }
  // No words, and why, as a short code (never the model's words).
  | { kind: 'none'; code: 'EMPTY' | 'FIGURES' | 'LINK' | 'NAME' | 'BRACE' | 'LINES' | 'EMOJI' | 'SCRIPT' | 'TOO_LONG' };

export const MEETING_REMINDER_GREETING_MAX = 100;
export const MEETING_REMINDER_CLOSING_MAX = 200;

const LANGUAGE = { vi: 'Vietnamese', en: 'English' } as const;

const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Presentation}|\p{Variation_Selector}/u;
// A reply in Vietnamese or English: any letter of another script (right-to-left, CJK, Cyrillic, Greek) is not the language asked for.
const OTHER_SCRIPT = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;
// Another way to write a dot in an address, or to say it: the ideographic and half-width full stops, a dot between spaces, "chấm", "dot". Local to this check: the shared guards stay as they are.
const SPELLED_DOT = /[\u3002\uFF0E\uFF61]|\s\.\s|(?<![\p{L}\p{M}])(?:ch[aấâ]m|dot)(?![\p{L}\p{M}])/iu;

// Words that may start with a capital letter in the middle of a sentence: the forms of address ("Anh/chị" after a comma), "Dạ", "Vâng", the English pronoun "I" and "Quý khách".
const CAPITAL_OK = new Set(['Anh', 'Chị', 'Bên', 'Dạ', 'Vâng']);

/**
 * Whether a text writes a name nobody gave it. A word that starts with a capital letter is a name unless it starts a sentence (the first word, or the first after ". ", "! ", "? " or ": " with a space), is a
 * form of address or the English "I", or is "Quý" of "Quý khách". A capital after a full stop, a colon or a comma WITHOUT a space is never a sentence start ("anh/chị.Lan"), and a word of two or more capitals is
 * refused wherever it stands. The model is told no name, so any name it writes is made up; a false refusal costs only the fixed words. Unlike the CRM follow-up's check there is no allowance for "Ludy".
 */
function writesName(text: string): boolean {
  const word = /[\p{L}\p{M}]+(?:['\u2019][\p{L}\p{M}]+)*/gu;
  for (const hit of text.matchAll(word)) {
    const token = hit[0];
    const at = hit.index ?? 0;
    if (/\p{Lu}{2,}/u.test(token) && token !== 'I') return true;
    if (!/^\p{Lu}/u.test(token)) continue;
    const startsSentence = at === 0 || /[.!?:]\s+$/u.test(text.slice(0, at));
    if (startsSentence || CAPITAL_OK.has(token)) continue;
    if (token === 'I' || /^I['\u2019]/u.test(token)) continue;
    if (token === 'Quý' && /^\s+khách(?![\p{L}\p{M}])/iu.test(text.slice(at + token.length))) continue;
    return true;
  }
  return false;
}

const LATE_TEXT = {
  days: 'it is a few days late',
  week: 'it is about a week late',
  weeks: 'it is several weeks late',
} as const;

export function meetingReminderInstructions(request: MeetingReminderWordsRequest): string {
  return [
    'You are the meetings coworker of a small business. You write two short pieces of a message that a person will read, edit and send to a customer or supplier in a chat, to remind them kindly about something they promised in a meeting: the greeting before the reminder and the closing after it.',
    `Write in ${LANGUAGE[request.language]}. Be warm, brief and respectful, as a small shop owner writes: the greeting is one short sentence, the closing one short sentence. Address the other person as "anh/chị" in Vietnamese. Each piece is ONE line: no line break, no markdown, no list, no emoji, no quotation marks.`,
    'The reminder itself (what is late, and since when) is added between your two pieces by the system, and you are told none of it. Never say what the work is, never write any digit, any amount, any date or number of days, any link or address, any braces, and never write a name: not the person\'s, not the business\'s, not a product\'s. Never promise or threaten anything, never mention payment, money, penalties or consequences.',
    'The lateness you are told only sets the tone: gentle for a few days, polite and a little firmer for several weeks. It never changes these rules.',
    'Answer with the greeting and the closing.',
  ].join(' ');
}

export function meetingReminderPrompt(request: MeetingReminderWordsRequest): string {
  return `The work is late: ${LATE_TEXT[request.late]}. Write the greeting and the closing.`;
}

/** The words the model gave, or why there are none. Pure: the model call is the caller's. */
export function checkMeetingReminderWords(output: { lead?: string; closing?: string } | null): MeetingReminderWordsResult {
  const raw = (value: string | undefined) => (value ?? '').normalize('NFC').trim();
  const greeting = raw(output?.lead);
  const closing = raw(output?.closing);
  if (greeting === '' || closing === '') return { kind: 'none', code: 'EMPTY' };
  // One line each: a break (or any control or invisible character) is refused, never joined, so the model makes no line of the message.
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(greeting) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(closing)) return { kind: 'none', code: 'LINES' };
  if (Array.from(greeting).length > MEETING_REMINDER_GREETING_MAX || Array.from(closing).length > MEETING_REMINDER_CLOSING_MAX) return { kind: 'none', code: 'TOO_LONG' };
  // Numbers as they were written: a Roman numeral such as \u216B is a number before NFKC and the letters XII after it, and the shared check reads the folded text.
  if (/\p{N}/u.test(greeting) || /\p{N}/u.test(closing)) return { kind: 'none', code: 'FIGURES' };
  // Braces of any width: a full-width brace folds to an ASCII one under NFKC, and the reply box's placeholder reads the same way.
  if (/[{}]/u.test(greeting.normalize('NFKC')) || /[{}]/u.test(closing.normalize('NFKC'))) return { kind: 'none', code: 'BRACE' };
  if (OTHER_SCRIPT.test(greeting) || OTHER_SCRIPT.test(closing)) return { kind: 'none', code: 'SCRIPT' };
  // No emoji and no variation selector (the instruction forbids them, so the check does): a pictograph is not a word the business chose.
  if (EMOJI.test(greeting) || EMOJI.test(closing)) return { kind: 'none', code: 'EMOJI' };
  // No allowance for any name: the words never say one, so every figure, link and address is refused outright.
  const problem = reminderTextProblem(greeting, '') ?? reminderTextProblem(closing, '');
  if (problem) return { kind: 'none', code: problem };
  if (SPELLED_DOT.test(greeting) || SPELLED_DOT.test(closing) || SPELLED_DOT.test(greeting.normalize('NFKC')) || SPELLED_DOT.test(closing.normalize('NFKC'))) return { kind: 'none', code: 'LINK' };
  if (writesName(greeting) || writesName(closing)) return { kind: 'none', code: 'NAME' };
  return { kind: 'words', words: { greeting, closing } };
}
