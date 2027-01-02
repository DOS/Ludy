// SPDX-License-Identifier: AGPL-3.0-only
// Pure, deterministic search filter token parser and composer for Ludy Mail (#13864).
// Supports composable operators (has:attachment, is:unread, is:flagged, is:important, from:<value>)
// while preserving Vietnamese accented and accent-free free-text search (#13745).
import type { MailFolderKind, MailThreadSummaryView } from './types.ts';

export type MailSearchTokenKind = 'has_attachment' | 'is_unread' | 'is_flagged' | 'is_important' | 'from';

export interface MailSearchFilterFlags {
  unreadOnly?: boolean | undefined;
  flaggedOnly?: boolean | undefined;
  importantOnly?: boolean | undefined;
  attachmentsOnly?: boolean | undefined;
}

export interface MailSearchToken {
  id: string;
  kind: MailSearchTokenKind;
  /** Value for `from:` tokens (empty string for other operators). */
  value: string;
  /** Start offset (inclusive) in the raw search string. */
  start: number;
  /** End offset (exclusive) in the raw search string. */
  end: number;
}

export interface ParsedMailSearchQuery {
  freeText: string;
  fromTerms: string[];
  unreadOnly: boolean;
  flaggedOnly: boolean;
  importantOnly: boolean;
  attachmentsOnly: boolean;
  /** Recognized active tokens rendered as removable chips (excludes bare empty `from:`). */
  tokens: MailSearchToken[];
}

/**
 * Lowercases and removes Vietnamese combining diacritics (mapping d-stroke to `d`)
 * for accent-free client-side matching consistent with #13745.
 */
export function foldMailSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .trim();
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isOperatorWord(word: string): boolean {
  const lower = word.toLowerCase();
  return (
    lower === 'has:attachment' ||
    lower === 'has:attachments' ||
    lower === 'is:unread' ||
    lower === 'is:flagged' ||
    lower === 'is:starred' ||
    lower === 'is:important' ||
    lower.startsWith('from:')
  );
}

/**
 * Linear-time parser for Ludy Mail search queries.
 * Recognizes `has:attachment(s)`, `is:unread`, `is:flagged`, `is:starred`, `is:important`,
 * and `from:<value>` (including quoted `from:"Nguyen An"`). All other text, including
 * times (`10:30`), URLs, and Vietnamese words, stays untouched in `freeText`.
 */
export function parseMailSearchQuery(raw: string): ParsedMailSearchQuery {
  const freeParts: string[] = [];
  const fromTerms: string[] = [];
  const tokens: MailSearchToken[] = [];
  let unreadOnly = false;
  let flaggedOnly = false;
  let importantOnly = false;
  let attachmentsOnly = false;

  let i = 0;
  const len = raw.length;

  while (i < len) {
    while (i < len && isWhitespace(raw[i]!)) i += 1;
    if (i >= len) break;

    const start = i;
    if (raw.slice(i, i + 5).toLowerCase() === 'from:') {
      const rawValueStart = i + 5;
      let valueStart = rawValueStart;
      while (valueStart < len && isWhitespace(raw[valueStart]!)) valueStart += 1;
      const skippedWhitespace = valueStart > rawValueStart;
      let valueEnd = valueStart;
      let value = '';
      if (valueStart < len && raw[valueStart] === '"') {
        let j = valueStart + 1;
        while (j < len && raw[j] !== '"') j += 1;
        value = raw.slice(valueStart + 1, j).trim();
        valueEnd = j < len ? j + 1 : j;
      } else if (valueStart < len) {
        let j = valueStart;
        while (j < len && !isWhitespace(raw[j]!)) j += 1;
        const word = raw.slice(valueStart, j);
        if (skippedWhitespace && isOperatorWord(word)) {
          // Leave recognized operators for the main loop instead of consuming them as sender text.
          i = valueStart;
          continue;
        }
        value = word.trim();
        valueEnd = j;
      }
      i = valueEnd;
      if (value.length > 0) {
        if (fromTerms.length === 0) {
          fromTerms.push(value);
          tokens.push({
            id: `from:${start}:${value.toLowerCase()}`,
            kind: 'from',
            value,
            start,
            end: valueEnd,
          });
        } else {
          // Keep any extra `from:` token verbatim in freeText instead of silently dropping its prefix.
          freeParts.push(raw.slice(start, valueEnd));
        }
      }
      continue;
    }

    let j = i;
    while (j < len && !isWhitespace(raw[j]!)) j += 1;
    const word = raw.slice(i, j);
    const lower = word.toLowerCase();
    i = j;

    if (lower === 'has:attachment' || lower === 'has:attachments') {
      attachmentsOnly = true;
      tokens.push({
        id: `has_attachment:${start}`,
        kind: 'has_attachment',
        value: '',
        start,
        end: j,
      });
    } else if (lower === 'is:unread') {
      unreadOnly = true;
      tokens.push({
        id: `is_unread:${start}`,
        kind: 'is_unread',
        value: '',
        start,
        end: j,
      });
    } else if (lower === 'is:flagged' || lower === 'is:starred') {
      flaggedOnly = true;
      tokens.push({
        id: `is_flagged:${start}`,
        kind: 'is_flagged',
        value: '',
        start,
        end: j,
      });
    } else if (lower === 'is:important') {
      importantOnly = true;
      tokens.push({
        id: `is_important:${start}`,
        kind: 'is_important',
        value: '',
        start,
        end: j,
      });
    } else {
      freeParts.push(word);
    }
  }

  return {
    freeText: freeParts.join(' ').trim(),
    fromTerms,
    unreadOnly,
    flaggedOnly,
    importantOnly,
    attachmentsOnly,
    tokens,
  };
}

export function hasParsedMailSearchFilters(parsed: ParsedMailSearchQuery): boolean {
  return (
    parsed.unreadOnly ||
    parsed.flaggedOnly ||
    parsed.importantOnly ||
    parsed.attachmentsOnly ||
    parsed.fromTerms.length > 0
  );
}

/** Where a search looks: every folder but Spam and Trash, or the open folder only (#13965). */
export type MailSearchScope = 'mailbox' | 'folder';

/** The scope of the current search, or null when nothing is searched. In Spam and Trash a search starts in that folder. */
export function resolveMailSearchScope(input: {
  parsed: ParsedMailSearchQuery;
  chosen: MailSearchScope | null;
  folderKind: MailFolderKind | undefined;
}): MailSearchScope | null {
  const { parsed, chosen, folderKind } = input;
  if (!parsed.freeText && !hasParsedMailSearchFilters(parsed)) return null;
  return chosen ?? (folderKind === 'spam' || folderKind === 'trash' ? 'folder' : 'mailbox');
}

/**
 * Returns only free-text keywords for the server `search` query while stripping
 * operator syntax (`has:attachment`, `is:unread`, `from:...`) so Postgres full-text
 * search (#13745) never looks for literal operator tokens and `from:` stays scoped
 * strictly to the server `sender` filter (#13864).
 */
export function composeMailServerSearchQuery(parsed: ParsedMailSearchQuery): string | undefined {
  const free = parsed.freeText.trim();
  return free.length > 0 ? free.slice(0, 200) : undefined;
}

/**
 * Returns the active `from:` sender filter for the server `sender` parameter in `mail.thread.list`.
 */
export function composeMailServerSenderQuery(parsed: ParsedMailSearchQuery): string | undefined {
  const first = parsed.fromTerms[0]?.trim();
  return first && first.length > 0 ? first.slice(0, 200) : undefined;
}

/**
 * Inserts an operator helper token (such as `from:`) into the search box without
 * duplicating a trailing empty `from:` or breaking existing Vietnamese search terms.
 */
export function insertMailSearchToken(currentQuery: string, token: string): string {
  const normalizedToken = token.trim();
  if (!normalizedToken) return currentQuery;
  const trimmedEnd = currentQuery.replace(/\s+$/, '');
  if (!trimmedEnd) return normalizedToken;
  if (normalizedToken.toLowerCase() === 'from:' && /(?:^|\s)from:/i.test(trimmedEnd)) {
    return trimmedEnd;
  }
  const existingParts = trimmedEnd.split(/\s+/).map((part) => part.toLowerCase());
  if (!normalizedToken.endsWith(':') && existingParts.includes(normalizedToken.toLowerCase())) {
    return trimmedEnd;
  }
  return `${trimmedEnd} ${normalizedToken}`;
}

/**
 * Removes a single recognized operator token from the raw search string while
 * keeping all remaining keywords and operators intact.
 */
export function removeMailSearchToken(currentQuery: string, token: MailSearchToken): string {
  const before = currentQuery.slice(0, token.start);
  const after = currentQuery.slice(token.end);
  const safeBefore = after.trim().length > 0 ? before.replace(/(^|\s)(?:from:\s+)*from:\s*$/i, '$1') : before;
  return `${safeBefore} ${after}`.replace(/\s+/g, ' ').trim();
}

/**
 * Checks whether a thread matches all `from:` sender terms using accent-free
 * word matching across participant names and email addresses.
 */
export function threadMatchesFromTerms(
  thread: Pick<MailThreadSummaryView, 'participants'>,
  fromTerms: readonly string[],
): boolean {
  if (fromTerms.length === 0) return true;
  const hay = foldMailSearchText(
    thread.participants.map((p) => `${p.name ?? ''} ${p.address}`).join(' '),
  );
  if (!hay) return false;
  for (const term of fromTerms) {
    const words = foldMailSearchText(term).split(/\s+/).filter(Boolean);
    for (const word of words) {
      if (!hay.includes(word)) return false;
    }
  }
  return true;
}

/**
 * Checks whether a thread matches boolean filter flags.
 */
export function threadMatchesFilterFlags(
  thread: Pick<MailThreadSummaryView, 'unreadCount' | 'isFlagged' | 'isImportant' | 'hasAttachments'>,
  flags: MailSearchFilterFlags,
): boolean {
  if (flags.unreadOnly && thread.unreadCount <= 0) return false;
  if (flags.flaggedOnly && !thread.isFlagged) return false;
  if (flags.importantOnly && !thread.isImportant) return false;
  if (flags.attachmentsOnly && !thread.hasAttachments) return false;
  return true;
}

/**
 * Client-side filter matcher for standalone/uncontrolled MailWorkspace mode.
 * Applies operator flags, accent-free `from:` matching, and accent-free free-text search.
 */
export function threadMatchesParsedSearch(
  thread: Pick<
    MailThreadSummaryView,
    'subject' | 'snippet' | 'participants' | 'unreadCount' | 'isFlagged' | 'isImportant' | 'hasAttachments'
  >,
  parsed: ParsedMailSearchQuery,
  extraFlags: MailSearchFilterFlags = {},
): boolean {
  if (
    !threadMatchesFilterFlags(thread, {
      unreadOnly: extraFlags.unreadOnly || parsed.unreadOnly,
      flaggedOnly: extraFlags.flaggedOnly || parsed.flaggedOnly,
      importantOnly: extraFlags.importantOnly || parsed.importantOnly,
      attachmentsOnly: extraFlags.attachmentsOnly || parsed.attachmentsOnly,
    })
  ) {
    return false;
  }
  if (!threadMatchesFromTerms(thread, parsed.fromTerms)) return false;
  if (!parsed.freeText) return true;
  const hay = foldMailSearchText(
    [
      thread.subject,
      thread.snippet,
      ...thread.participants.map((p) => `${p.name ?? ''} ${p.address}`),
    ].join(' '),
  );
  const words = foldMailSearchText(parsed.freeText).split(/\s+/).filter(Boolean);
  return words.every((word) => hay.includes(word));
}
