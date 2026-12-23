// SPDX-License-Identifier: AGPL-3.0-only
// The opt-out of the follow-up email by reply (#12178, slice S6 of docs/plan/meetings-followup-email.md). The mail is transactional and carries no unsubscribe link or token: it says that a reply stops it, and a
// reply whose FIRST line is a stop word puts the sender's address on the org's suppression list (only for a reply that answers one of the org's follow-up mails to that very address, which the kernel checks; this file
// only reads the words). The words are a CLOSED set, Vietnamese and English, matched as the whole first line of what the sender wrote (quoted history and signature left out), after the case, the marks and a few
// polite words are folded: "Dừng", "STOP!", "Xin dừng gửi thư nhé ạ" stop; "không dừng được", "đừng dừng lại", "please don't stop", "stop by tomorrow" and every longer sentence do not. Pure string logic.
import { freshOfReply } from './email-text.ts';

/** The one line of the follow-up mail that says how to stop it, per language: no link, no token, no address. Printed only when a reply can reach the Inbox. */
export const FOLLOWUP_OPTOUT_LINE = {
  vi: 'Trả lời thư này để dừng nhận thư theo dõi.',
  en: 'Reply to this email to stop receiving follow-up emails.',
} as const;

const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}+/gu, '').replace(/đ/gu, 'd').replace(/Đ/gu, 'D');

// Written with their accents; the same words without accents (a phone keyboard) are added below, except the bare "dừng": "dung" alone is also "đúng" ("right") and must stop nothing.
const STOP_ACCENTED = [
  'dừng',
  'ngừng',
  'ngưng',
  'dừng gửi',
  'ngừng gửi',
  'ngưng gửi',
  'dừng gửi thư',
  'ngừng gửi thư',
  'ngưng gửi thư',
  'dừng gửi email',
  'ngừng gửi email',
  'ngưng gửi email',
  'dừng nhận thư',
  'ngừng nhận thư',
  'ngưng nhận thư',
  'dừng nhận email',
  'ngừng nhận email',
  'ngưng nhận email',
  'dừng nhận thư theo dõi',
  'ngừng nhận thư theo dõi',
  'ngưng nhận thư theo dõi',
  'đừng gửi thư nữa',
  'đừng gửi email nữa',
  'đừng gửi nữa',
  'không nhận thư nữa',
  'không nhận email nữa',
  'hủy nhận thư',
  'huỷ nhận thư',
  'hủy nhận email',
  'huỷ nhận email',
  'hủy đăng ký',
  'huỷ đăng ký',
] as const;
const STOP_ENGLISH = [
  'stop',
  'unsubscribe',
  'opt out',
  'stop emails',
  'stop email',
  'stop sending',
  'stop sending emails',
  'stop sending email',
  'stop sending me emails',
  'stop sending me email',
  'stop emailing me',
  'stop these emails',
  'no more emails',
  'remove me',
  'remove me from the list',
  'remove me from this list',
] as const;

/** The closed set of whole-line stop phrases, lower case, with and without accents. */
export const FOLLOWUP_STOP_PHRASES: ReadonlySet<string> = new Set([...STOP_ACCENTED, ...STOP_ACCENTED.map(fold).filter((p) => p !== 'dung'), ...STOP_ENGLISH]);

// Polite words that may stand in front of or behind a stop phrase and change nothing ("xin dừng gửi thư nhé ạ", "stop please", "unsubscribe, thanks"). Longest first.
const POLITE_BEFORE = ['vui lòng', 'vui long', 'làm ơn', 'lam on', 'please', 'xin', 'pls', 'plz'];
const POLITE_AFTER = ['thank you', 'thankyou', 'cảm ơn', 'cám ơn', 'cam on', 'giúp tôi', 'giúp mình', 'giùm', 'giúp', 'please', 'thanks', 'nhé', 'nhe', 'nha', 'now', 'ngay', 'pls', 'plz', 'ạ'];

// The line as it is compared: NFKC, no invisible characters, lower case, punctuation and symbols as blanks, one blank between words.
function key(line: string): string {
  return line
    .normalize('NFKC')
    .replace(/\p{Cf}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function stripPolite(text: string, words: readonly string[], atStart: boolean): string {
  let current = text;
  for (let changed = true; changed; ) {
    changed = false;
    for (const word of words) {
      if (atStart && current.startsWith(`${word} `)) {
        current = current.slice(word.length + 1);
        changed = true;
        break;
      }
      if (!atStart && current.endsWith(` ${word}`)) {
        current = current.slice(0, -(word.length + 1));
        changed = true;
        break;
      }
    }
  }
  return current;
}

/** The longest first line (in characters) read at all: a stop word is a short line, and a long one is a sentence. */
export const FOLLOWUP_STOP_LINE_MAX = 80;

/**
 * Whether the first line of what a sender wrote in a reply is a stop word: the whole line, after the polite words are folded away. The sender's own text only (quoted history, a signature and a forwarded block are left
 * out, as `freshOfReply` reads them). Anything longer than a short line, a stop word inside a sentence, a negation ("không dừng được", "đừng dừng lại") and a second line are no stop.
 */
export function isFollowupStopReply(body: string): boolean {
  const first = freshOfReply(body)
    .split('\n')
    .find((line) => line.trim() !== '');
  if (first === undefined || first.length > FOLLOWUP_STOP_LINE_MAX) return false;
  let phrase = key(first);
  if (phrase === '') return false;
  phrase = stripPolite(stripPolite(phrase, POLITE_BEFORE, true), POLITE_AFTER, false);
  return FOLLOWUP_STOP_PHRASES.has(phrase);
}
