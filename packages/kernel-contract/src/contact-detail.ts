// SPDX-License-Identifier: AGPL-3.0-only
// The rule for a way to reach someone in a text (#7589, #7667, #8881, #8882, #8914), as a pure function: it lives here so the Meetings module (an item's title flags, an owner or due text sent outside, and pre-meeting prep scrubbing) and the kernel's public
// page can use one rule without the page importing the module.
// What code finds wrong with an item's text: a link, an email address or a phone number in a title (a task is read by every member, and a title the model
// wrote from a transcript must not carry a way to reach someone off the page). Fixed words, never the text.
// Linear scans, no backtracking regex: a title is at most ITEM_TITLE_MAX (300) characters in the contract and in the table, and the scans are linear anyway.
import { plainLine } from './plain-line.ts';

export const hasLink = (lower: string): boolean => lower.includes('http://') || lower.includes('https://') || lower.includes('www.');
// An email: a non-empty part before an '@' and, between two '@' or after the last, a part with a '.' that has a character on each side of it.
function hasEmail(token: string): boolean {
  const parts = token.split('@');
  for (let i = 1; i < parts.length; i += 1) {
    const before = parts[i - 1] as string;
    const after = parts[i] as string;
    const dot = after.indexOf('.', 1);
    if (before.length > 0 && dot > 0 && dot < after.length - 1) return true;
  }
  return false;
}
// A date written with dashes or dots (2026-12-08, 08-12-2026, 08.12.2026) is a run of digits and separators too, but it is no way to reach anyone (#7667): a month of 1 to 12 and a day of 1 to 31, the year of four digits first
// or last. A longer run that only holds a date among other digits is not one.
function isDateRun(run: string): boolean {
  const ymd = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(run);
  const dmy = /^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/.exec(run);
  const month = Number(ymd ? ymd[2] : dmy ? dmy[2] : 0);
  const day = Number(ymd ? ymd[3] : dmy ? dmy[1] : 0);
  return (ymd !== null || dmy !== null) && month >= 1 && month <= 12 && day >= 1 && day <= 31;
}
// A phone-like run: digits with spaces, dots and dashes between them, nine characters or more from the first digit to the last, and not a date.
function hasPhone(text: string): boolean {
  let start = -1;
  let last = -1;
  for (let i = 0; i <= text.length; i += 1) {
    const c = i < text.length ? (text[i] as string) : '';
    const digit = c >= '0' && c <= '9';
    if (digit) {
      if (start < 0) start = i;
      last = i;
    } else if (!(c === ' ' || c === '\t' || c === '\n' || c === '.' || c === '-')) {
      if (start >= 0 && last - start + 1 >= 9 && !isDateRun(text.slice(start, last + 1))) return true;
      start = -1;
      last = -1;
    }
  }
  return false;
}
// True when the text holds a link, an email address or a phone-like run of digits (a date is not one).
export function holdsContactDetail(text: string): boolean {
  const lower = text.toLowerCase();
  return hasLink(lower) || hasPhone(text) || lower.split(/\s+/).some((token) => hasEmail(token));
}

const COMMON_DOMAIN_TLDS: ReadonlySet<string> = new Set([
  'com', 'net', 'org', 'io', 'co', 'vn', 'app', 'dev', 'ai', 'me', 'so', 'gg', 'ly', 'to', 'tv',
  'us', 'uk', 'jp', 'sg', 'au', 'ca', 'de', 'fr', 'kr', 'cn', 'in', 'edu', 'gov', 'biz', 'info',
  'xyz', 'site', 'online', 'store', 'cloud', 'tech', 'shop', 'pro', 'link', 'page', 'live', 'work',
  'team', 'chat',
]);

const WRAPPER_CHARS: ReadonlySet<string> = new Set([
  '(', ')', '[', ']', '{', '}', '<', '>', '.', ',', ';', ':', '!', '?', '"', "'", '«', '»', '“', '”', '‘', '’',
]);

function trimWrappers(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && WRAPPER_CHARS.has(token[start] as string)) start += 1;
  while (end > start && WRAPPER_CHARS.has(token[end - 1] as string)) end -= 1;
  return token.slice(start, end);
}

function hasSchemeOrWww(lower: string): boolean {
  return (
    hasLink(lower) ||
    lower.includes('ftp://') ||
    lower.includes('mailto:') ||
    lower.includes('tel:') ||
    lower.includes('sms:')
  );
}

function isDomainLabel(label: string): boolean {
  if (label.length === 0 || label.length > 63) return false;
  if (label[0] === '-' || label[label.length - 1] === '-') return false;
  for (let i = 0; i < label.length; i += 1) {
    const c = label[i] as string;
    const ok = (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c === '-';
    if (!ok) return false;
  }
  return true;
}

function isAsciiLetters(value: string): boolean {
  if (value.length < 2 || value.length > 24) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i] as string;
    if (!(c >= 'a' && c <= 'z')) return false;
  }
  return true;
}

function isDomainToken(lowerCore: string): boolean {
  let cut = lowerCore.length;
  for (let i = 0; i < lowerCore.length; i += 1) {
    const c = lowerCore[i] as string;
    if (c === '/' || c === '?' || c === '#') {
      cut = i;
      break;
    }
  }
  const hasPath = cut < lowerCore.length - 1;
  let host = lowerCore.slice(0, cut);
  const colonIdx = host.lastIndexOf(':');
  if (colonIdx > 0) {
    const port = host.slice(colonIdx + 1);
    let allDigits = port.length > 0 && port.length <= 5;
    for (let i = 0; allDigits && i < port.length; i += 1) {
      const c = port[i] as string;
      if (!(c >= '0' && c <= '9')) allDigits = false;
    }
    if (allDigits) host = host.slice(0, colonIdx);
  }
  if (!host.includes('.')) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!isDomainLabel(label)) return false;
  }
  const tld = labels[labels.length - 1] as string;
  if (!isAsciiLetters(tld)) return false;
  return hasPath || labels.length >= 3 || COMMON_DOMAIN_TLDS.has(tld);
}

function isContactToken(token: string): boolean {
  const nfkcLower = token.normalize('NFKC').toLowerCase();
  if (hasSchemeOrWww(nfkcLower) || hasEmail(nfkcLower)) return true;
  const core = trimWrappers(nfkcLower);
  if (core === '') return false;
  if (hasEmail(core) || isDomainToken(core)) return true;
  const colonIdx = core.indexOf(':');
  if (colonIdx > 0 && colonIdx < core.length - 1) {
    const afterColon = trimWrappers(core.slice(colonIdx + 1));
    if (afterColon !== '' && (hasSchemeOrWww(afterColon) || hasEmail(afterColon) || isDomainToken(afterColon))) return true;
  }
  return false;
}

function isDigitChar(ch: string): boolean {
  return (ch >= '0' && ch <= '9') || (ch >= '\uff10' && ch <= '\uff19');
}

function isPhoneSep(ch: string): boolean {
  return ch === ' ' || ch === '.' || ch === '-' || ch === '(' || ch === ')' || ch === '+' || ch === '\uff0b' || ch === '\uff08' || ch === '\uff09' || ch === '\uff0d' || ch === '\uff0e';
}

function stripPhoneRuns(text: string): string {
  const parts: string[] = [];
  let i = 0;
  const len = text.length;
  while (i < len) {
    const ch = text[i] as string;
    const canStart =
      isDigitChar(ch) ||
      ((ch === '+' || ch === '\uff0b' || ch === '(' || ch === '\uff08') &&
        ((i + 1 < len && (isDigitChar(text[i + 1] as string) || text[i + 1] === '+' || text[i + 1] === '\uff0b' || text[i + 1] === '(' || text[i + 1] === '\uff08' || text[i + 1] === ' ')) ||
          (i + 2 < len && isDigitChar(text[i + 2] as string))));
    if (!canStart) {
      parts.push(ch);
      i += 1;
      continue;
    }
    let j = i;
    let digits = 0;
    let lastDigitPos = -1;
    while (j < len) {
      const c = text[j] as string;
      if (isDigitChar(c)) {
        digits += 1;
        lastDigitPos = j;
        j += 1;
      } else if (isPhoneSep(c)) {
        j += 1;
      } else {
        break;
      }
    }
    if (lastDigitPos < 0) {
      parts.push(ch);
      i += 1;
      continue;
    }
    let end = lastDigitPos + 1;
    if ((ch === '(' || ch === '\uff08') && end < len && (text[end] === ')' || text[end] === '\uff09')) {
      end += 1;
    }
    const candidate = text.slice(i, end);
    const normalized = candidate.normalize('NFKC').trim();
    if (digits >= 7 && !isDateRun(normalized)) {
      parts.push(' ');
    } else {
      parts.push(candidate);
    }
    i = end;
  }
  return parts.join('');
}

/**
 * Strips emails, phone numbers (including +84 and formatted/bracketed 7+ digit runs while preserving dates),
 * URLs/domains, and invisible/bidi/control/tag characters in linear time, then truncates cleanly by code points (#8914).
 * Fails closed to '' if `holdsContactDetail` still detects any contact pattern.
 */
export function scrubContactDetails(raw: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return '';
  const clean = plainLine(raw, raw.length);
  if (clean === '') return '';
  const keptTokens = clean.split(' ').filter((token) => token !== '' && !isContactToken(token));
  const noPhones = stripPhoneRuns(keptTokens.join(' '));
  const collapsed = noPhones.replace(/\s+/g, ' ').trim();
  if (collapsed === '') return '';
  if (holdsContactDetail(collapsed.normalize('NFKC'))) return '';
  return [...collapsed].slice(0, maxCodePoints).join('').trim();
}
