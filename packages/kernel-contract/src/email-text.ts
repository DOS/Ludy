// SPDX-License-Identifier: AGPL-3.0-only
// An email shown as a chat bubble or passed to Vy after stripping quoted history and signature (#2439, #6299):
// the new text on top, the quoted history and the signature separated cleanly. Pure string logic, zero DOM/React imports.

export interface SplitEmail {
  // What the sender wrote this time.
  fresh: string;
  // The history quoted under it, and the signature, as written; empty when there is none.
  quoted: string;
}

// "On <date>, <name> wrote:" and its Vietnamese form; a client may wrap it onto a second line, so the line and the next are both tried.
const WROTE = [/^on .{3,300} wrote:$/i, /^vào .{3,300} đã viết:$/i];
const RULE = /^-{2,}\s*(?:original message|forwarded message|thư gốc|tin nhắn gốc)\s*-{2,}$/i;
const HEADER = /^(?:from|từ):\s/i;
const NEXT_HEADER = /^(?:sent|date|to|cc|subject|gửi|đã gửi|ngày|tới|đến|chủ đề):/i;

// For each line, whether it and every line after it is blank or a "> quoted" line, computed in one pass.
function quoteTail(lines: readonly string[]): boolean[] {
  const tail = Array.from({ length: lines.length }, () => false);
  let all = true;
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = (lines[i] ?? '').trim();
    all = all && (t === '' || t.startsWith('>'));
    tail[i] = all;
  }
  return tail;
}

function startsQuote(lines: readonly string[], i: number, tail: readonly boolean[]): boolean {
  const line = (lines[i] ?? '').trim();
  const next = (lines[i + 1] ?? '').trim();
  if (line === '') return false;
  if (RULE.test(line) || /^_{10,}$/.test(line) || line === '--') return true;
  if (WROTE.some((re) => re.test(line) || re.test(`${line} ${next}`))) return true;
  // The header block a forwarded or Outlook-style reply repeats: "From:" followed by another header, so a sentence that begins "From:" stays.
  if (HEADER.test(line) && NEXT_HEADER.test(next)) return true;
  // A trailing block of "> quoted" lines.
  return line.startsWith('>') && tail[i] === true;
}

export function splitQuoted(body: string): SplitEmail {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const tail = quoteTail(lines);
  const cut = lines.findIndex((_, i) => startsQuote(lines, i, tail));
  if (cut <= 0) return { fresh: body.trim(), quoted: '' };
  const fresh = lines.slice(0, cut).join('\n').trim();
  // A mail that is all quote (a forward with no comment) is shown whole rather than as an empty bubble.
  if (fresh === '') return { fresh: body.trim(), quoted: '' };
  return { fresh, quoted: lines.slice(cut).join('\n').trim() };
}

// The customer's own words of a reply, for what a model reads and what a badge quotes (#7507). `splitQuoted` serves a chat bubble: it leaves a body whole when it cannot tell where the new text starts
// (the attribution on the first line, or "> quoted" lines mixed in with the answers), which is right for a person who reads it. A claim shown as the customer's must never be our own mail quoted back at us, so
// this one is strict: every "> quoted" line goes wherever it stands; an attribution line ("On ... wrote:" and its Vietnamese form, wrapped or not) followed by quoted lines goes too, and the answers written
// above, between or under the quote stay; a rule line ("-----Original Message-----"), a header block ("From:" then another header), a signature mark ("--") or an attribution followed by unquoted history
// ends the customer's text there, even on the first line. Text that is all quote gives ''.
const seen = (line: string | undefined): string => (line ?? '').normalize('NFKC').replace(/\p{Cf}+/gu, '').trim();

export function freshOfReply(body: string): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    // Judged as the model will read it: NFKC (a full-width "＞" is a quote mark) and no invisible characters in front of it (followupClean strips them after this).
    const line = seen(lines[i]);
    const next = seen(lines[i + 1]);
    if (RULE.test(line) || /^_{10,}$/.test(line) || line === '--') break;
    if (HEADER.test(line) && NEXT_HEADER.test(next)) break;
    const single = WROTE.some((re) => re.test(line));
    const wrapped = !single && line !== '' && WROTE.some((re) => re.test(`${line} ${next}`));
    if (single || wrapped) {
      // The history under the attribution is quoted line by line, or it is the old mail written out whole: in that case nothing after it is the customer's.
      // Only up to the first non-blank line is looked at (a body of many attribution lines stays linear).
      let j = i + (wrapped ? 2 : 1);
      while (j < lines.length && seen(lines[j]) === '') j++;
      if (j >= lines.length || !seen(lines[j]).startsWith('>')) break;
      if (wrapped) i += 1;
      continue;
    }
    if (line.startsWith('>')) continue;
    kept.push(lines[i] ?? '');
  }
  return kept.join('\n').trim();
}
