// SPDX-License-Identifier: AGPL-3.0-only
// The quoted original below a reply (#14065). The composer keeps it apart from the text the person writes, and it is
// added below the signature only when the email is sent. Plain text, never Bcc.
import { formatMailAddress, formatOriginalDate, toOneLine } from './mail-utils.ts';
import type { MailMessageView } from './types.ts';

type QuoteLanguage = 'vi' | 'en';

const TRUNCATED_NOTE: Record<QuoteLanguage, string> = {
  vi: '> [Nội dung thư gốc quá dài nên đã được cắt bớt]',
  en: '> [The original message was too long and has been cut]',
};

/** `mail.draft.save` accepts this many characters in one email. */
export const MAIL_BODY_MAX_CHARS = 200_000;
const QUOTE_MAX_CHARS = 100_000;

/** Cuts a quote at the end of a line, and says so. Null when not even one line of the original fits. */
function fitQuote(quote: string, maxChars: number, note: string): string | null {
  if (quote.length <= maxChars) return quote;
  const room = maxChars - note.length - 1;
  const headerEnd = quote.indexOf('\n');
  if (room <= headerEnd + 2) return null;
  const lineEnd = quote.lastIndexOf('\n', room);
  // One very long line: cut inside it, without leaving half a character.
  const cut =
    lineEnd > headerEnd ? quote.slice(0, lineEnd) : quote.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
  return `${cut}\n${note}`;
}

/** The original as quoted text: who wrote it and when, then every line after `> `. Null when there is nothing to quote. */
export function buildReplyQuote(
  message: Pick<MailMessageView, 'status' | 'from' | 'sentAt' | 'bodyText'>,
  language: QuoteLanguage,
): string | null {
  if (message.status !== 'sent' && message.status !== 'received') return null;
  const original = message.bodyText.replace(/\r\n?/g, '\n').trim();
  if (!original) return null;
  const sender = toOneLine(formatMailAddress(message.from));
  const date = formatOriginalDate(message.sentAt, language);
  const header = language === 'en' ? `On ${date}, ${sender} wrote:` : `Vào ${date}, ${sender} đã viết:`;
  const lines = original
    .split('\n')
    .map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`.trimEnd()));
  return fitQuote([header, ...lines].join('\n'), QUOTE_MAX_CHARS, TRUNCATED_NOTE[language]);
}

// The server does not store that the person left the original out, so it is remembered here while the app stays open.
const draftsWithoutQuote = new Set<string>();

export function rememberQuoteChoice(draftId: string, omitted: boolean): void {
  if (omitted) draftsWithoutQuote.add(draftId);
  else draftsWithoutQuote.delete(draftId);
}

export function isQuoteOmitted(draftId: string): boolean {
  return draftsWithoutQuote.has(draftId);
}

function isAttribution(line: string | undefined): boolean {
  const text = line?.trimEnd() ?? '';
  return text.endsWith('đã viết:') || text.endsWith('wrote:');
}

/** Whether a body already quotes an email, wherever the quote is. */
export function hasReplyQuote(bodyText: string): boolean {
  const lines = bodyText.split(/\r?\n/);
  let afterAttribution = false;
  for (const line of lines) {
    if (afterAttribution && line.startsWith('>')) return true;
    if (isAttribution(line)) afterAttribution = true;
    else if (line.trim()) afterAttribution = false;
  }
  return false;
}

/** Splits off a quoted original that ends the body. Null when there is none, or when the person wrote below it. */
export function splitReplyQuote(bodyText: string): { note: string; quote: string } | null {
  const lines = bodyText.split(/\r?\n/);
  let index = lines.length - 1;
  let quoted = false;
  while (index >= 0 && (lines[index]!.startsWith('>') || !lines[index]!.trim())) {
    if (lines[index]!.startsWith('>')) quoted = true;
    index -= 1;
  }
  if (!quoted || !isAttribution(lines[index])) return null;
  // Gmail breaks a long "On ... wrote:" line in two.
  const startsAttribution = (line: string | undefined) => /^(On|Vào) /.test(line ?? '');
  if (!startsAttribution(lines[index]) && startsAttribution(lines[index - 1])) index -= 1;
  return {
    note: lines.slice(0, index).join('\n').trimEnd(),
    quote: lines.slice(index).join('\n').trimEnd(),
  };
}

/** Adds the quote below a signed body. The person's own text always wins the space: the quote is cut, or left out. */
export function appendReplyQuote(signedBody: string, quotedText: string | null | undefined): string {
  if (!quotedText) return signedBody;
  const note = signedBody.trimEnd();
  if (!note) return quotedText;
  const language: QuoteLanguage = quotedText.startsWith('On ') ? 'en' : 'vi';
  const quote = fitQuote(quotedText, MAIL_BODY_MAX_CHARS - note.length - 2, TRUNCATED_NOTE[language]);
  return quote ? `${note}\n\n${quote}` : signedBody;
}
