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

// "Hủy đăng ký" and "remove me" alone are not here: both have meanings in a meeting (cancel a registration, remove me from the invite), so a reply that is only those words is left in the Inbox for a person.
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

// What may follow the stop line, after a blank line: a polite closing or a mail client's signature line ("Thanks,", "Trân trọng", "Sent from my iPhone"), then at most a few short lines (a name, a title). Anything else is a
// second sentence, so the reply is a message and no stop ("Dừng" then "lại dự án nhé", "Stop" then "the project now"). Compared folded (no accents), lower case, no punctuation.
const CLOSINGS = ['thanks', 'thank you', 'thx', 'tks', 'cam on', 'xin cam on', 'tran trong', 'tran trong cam on', 'best regards', 'kind regards', 'regards', 'best', 'sincerely', 'cheers', 'sent from', 'get outlook', 'gui tu'];
const SIGNATURE_LINES_MAX = 5;
const SIGNATURE_LINE_MAX = 60;

// A closing word, then at most a name or a device after it ("thanks an", "best regards nguyen van a", "sent from my iphone"): a longer line is a sentence.
const CLOSING_TAIL_WORDS_MAX = 4;
// The closings that name a device or a mail client ("sent from my iphone", "gửi từ iPhone của tôi"): their tail is words of a sentence by nature ("my", "tôi"), so it is not read against the sentence words. It is read against the words of a
// device or a mail client instead (#12198): after "sent from", "get outlook" or "gửi từ" only those words may follow, so "Sent from cancel the deal" is no signature. A device or client the list does not know is a miss, never a false stop.
const DEVICE_CLOSINGS = new Set(['sent from', 'get outlook', 'gui tu']);
const DEVICE_WORDS = new Set([
  // the glue of "sent from my iPhone", "Get Outlook for iOS", "Yahoo Mail on Android", "Gửi từ iPhone của tôi"
  'my', 'the', 'a', 'on', 'for', 'via', 'using', 'with', 'cua', 'toi', 'minh', 'em', 'anh', 'chi',
  // devices and platforms
  'iphone', 'ipad', 'ipod', 'ios', 'android', 'samsung', 'galaxy', 'pixel', 'huawei', 'xiaomi', 'oppo', 'vivo', 'nokia', 'blackberry', 'windows', 'mac', 'macbook', 'laptop', 'computer', 'tablet', 'phone', 'smartphone', 'mobile', 'device', 'watch',
  // mail clients and services
  'outlook', 'gmail', 'yahoo', 'mail', 'email', 'app', 'zimbra', 'thunderbird', 'spark', 'superhuman',
  // Vietnamese: điện thoại, di động, máy tính, bảng, thiết bị
  'dien', 'thoai', 'di', 'dong', 'may', 'tinh', 'bang', 'thiet', 'bi',
]);
// "hoãn" (postpone, a tilde) folds to the same letters as the given name "Hoàn" (a grave accent) (#12198). It is read on the line as written, before the folding drops the accents: the tilde form is the instruction anywhere in the line, and, when the line opens
// with a closing word ("Thanks hoan", "Trân trọng, hoan hop dong"), so is the form with no marks at all (a name is not typed that way after a thanks; "Hoàn" with its own accent is a name and stays one).
const POSTPONE_TILDE = /ho\u00e3n/u;
function postponeWord(line: string, plainToo: boolean): boolean {
  const raw = line.normalize('NFKC').toLowerCase().normalize('NFC');
  return POSTPONE_TILDE.test(raw) || (plainToo && raw.split(/[^\p{L}\p{M}]+/u).includes('hoan'));
}
const opensWithClosing = (line: string): boolean => {
  const folded = fold(key(line));
  return CLOSINGS.some((word) => folded === word || folded.startsWith(`${word} `));
};
function closing(line: string): boolean {
  if (postponeWord(line, true)) return false;
  const folded = fold(key(line));
  return CLOSINGS.some((word) => {
    if (folded === word) return true;
    if (!folded.startsWith(`${word} `)) return false;
    const tail = folded.slice(word.length + 1).split(' ');
    // A name or a short thanks after the closing word, never a sentence ("thanks dừng dự án luôn", "thanks halt it all").
    if (tail.length > CLOSING_TAIL_WORDS_MAX) return false;
    return DEVICE_CLOSINGS.has(word) ? tail.every((w) => DEVICE_WORDS.has(w)) : !tail.some((w) => SENTENCE_WORDS.has(w));
  });
}

// Words that make a line a sentence and not a name or a title (folded: no accents, lower case): pronouns, negations, requests, and the words of a stop or of a project talk. A name line that holds one is no signature, so a short
// second sentence under a closing ("Thanks" then "stop the project") stops nothing. A real name that holds one ("Dũng") is a miss, never a false stop. The check does not read capitals: a reply typed in upper or lower case reads the same.
const SENTENCE_WORDS = new Set([
  'i', 'me', 'my', 'we', 'you', 'your', 'the', 'is', 'are', 'was', 'be', 'to', 'it', 'this', 'that', 'please', 'pls', 'plz', 'stop', 'mean', 'call', 'back', 'not', 'no', 'do', 'dont', 'cant', 'can', 'will', 'want', 'need', 'but', 'now', 'today', 'tomorrow', 'project', 'unsubscribe', 'remove',
  'halt', 'cancel', 'pause', 'postpone', 'freeze', 'defer', 'delay', 'terminate', 'suspend', 'abort', 'quit', 'revoke', 'withdraw', 'delete', 'kill', 'end', 'huy', 'dung', 'ngung', 'khong', 'chua', 'hay', 'toi', 'minh', 'xin', 'muon', 'nhe', 'nha', 'duoc', 'du', 'lai', 'gui', 'nhan', 'thu', 'viec', 'cho', 'dau', 'roi', 'va',
]);
const PHONE_LINE = /^(?:(?:tel|phone|mobile|zalo|sđt|đt|dt)\s*[:.]?\s*)?\+?[\d\s().-]{6,20}$/iu;
const NAME_WORDS_MAX = 5;

// A line that looks like what stands under a closing: a closing, a phone number, or a name or title of a few words that holds none of the words of a sentence and no sentence punctuation.
function signatureLine(line: string): boolean {
  const text = line.normalize('NFKC').replace(/\p{Cf}+/gu, '').trim();
  if (text === '' || text.length > SIGNATURE_LINE_MAX) return false;
  // The postpone word is judged first, so a closing before it ("Thanks, hoãn hợp đồng") does not sign it (#12198).
  if (postponeWord(text, opensWithClosing(text))) return false;
  if (closing(text) || PHONE_LINE.test(text)) return true;
  if (/[.!?;:@/\\]/u.test(text)) return false;
  const words = fold(text.toLowerCase()).replace(/[,'’]/gu, ' ').split(/\s+/u).filter((w) => w !== '');
  // On a line with no closing word, "hoan" without marks is read as the instruction ("hoan hop dong") except at the end of the line, where a Vietnamese name has its given name ("Nguyễn Văn Hoàn", "Hoan"): a name with it in the middle
  // ("Phạm Hoàn Kiếm") is a miss, never a false stop.
  return words.length > 0 && words.length <= NAME_WORDS_MAX && !words.some((w, at) => SENTENCE_WORDS.has(w) || (w === 'hoan' && at < words.length - 1));
}

/**
 * Whether what a sender wrote in a reply is a stop: the sender's own text (quoted history, a signature rule and a forwarded block left out, as `freshOfReply` reads them) is one short line that is a stop word after the polite
 * words are folded away, followed at most by a blank line and a closing or signature. A line that asks ("Dừng?", "Stop?"), a stop word inside a sentence, a negation ("không dừng được", "đừng dừng lại"), a line that goes on on the
 * next line ("Dừng" then "lại dự án nhé") and anything else after the line are no stop.
 */
export function isFollowupStopReply(body: string): boolean {
  if (typeof body !== 'string') return false;
  const lines = freshOfReply(body).split('\n');
  const at = lines.findIndex((line) => line.trim() !== '');
  if (at < 0) return false;
  const first = lines[at] as string;
  // A line that asks is no stop, wherever the mark stands ("Dừng?", "Stop? please", "Dừng?!").
  if (first.length > FOLLOWUP_STOP_LINE_MAX || /[?？‽⁇⁈⁉]/u.test(first.normalize('NFKC').replace(/\p{Cf}+/gu, ''))) return false;
  const rest = lines.slice(at + 1);
  const next = rest.findIndex((line) => line.trim() !== '');
  if (next >= 0) {
    const tail = rest.slice(next).filter((line) => line.trim() !== '');
    // The next words come after a blank line, open with a closing, and every line of them is a closing, a name, a title, a phone or a device line (at most five): a second sentence is no signature.
    if (next === 0 || !closing(rest[next] as string) || tail.length > SIGNATURE_LINES_MAX || !tail.every(signatureLine)) return false;
  }
  let phrase = key(first);
  if (phrase === '') return false;
  phrase = stripPolite(stripPolite(phrase, POLITE_BEFORE, true), POLITE_AFTER, false);
  return FOLLOWUP_STOP_PHRASES.has(phrase);
}
