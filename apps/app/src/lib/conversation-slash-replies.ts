// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for Intercom/Pancake/Front-style `/` slash quick-reply autocomplete in the Inbox reply composer (#13811).
import type { SavedReplyView } from '@ludy/kernel-contract';
import { foldForSearch } from './conversation-note-mentions.ts';

export interface SlashReplyRange {
  start: number;
  end: number;
  query: string;
}

export const SLASH_REPLY_LIMIT = 8;
export const SLASH_REPLY_QUERY_MAX = 60;
export const SLASH_IME_ESCAPE_GRACE_MS = 100;

export type InsertSlashReplyResult =
  | { fits: true; nextText: string; nextCursor: number }
  | { fits: false; nextText: string; nextCursor: number };

/**
 * Finds an active `/query` quick-reply token immediately preceding the composer cursor.
 * Returns null if `/` is not preceded by start-of-string or whitespace (blocking URLs like `https://`,
 * dates like `12/05`, and words like `foo/bar`), or if whitespace or another `/` appears after it.
 */
export function findActiveSlashReplyQuery(text: string, cursor: number): SlashReplyRange | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const slash = before.lastIndexOf('/');
  if (slash < 0) return null;
  if (slash > 0 && !/\s/.test(before[slash - 1] ?? '')) return null;
  const query = before.slice(slash + 1);
  if (/[\s/]/.test(query) || query.length > SLASH_REPLY_QUERY_MAX) return null;
  return { start: slash, end: safeCursor, query };
}

/**
 * Filters and ranks saved replies by Vietnamese-diacritic-insensitive match on title, keywords, and body.
 * Ranking: exact title/keyword > prefix title/keyword > substring title/keyword > substring body,
 * breaking ties by `useCount` descending and then original order.
 */
export function filterSlashReplies<T extends SavedReplyView>(
  replies: readonly T[],
  query: string,
  limit = SLASH_REPLY_LIMIT,
): T[] {
  const needle = foldForSearch(query.trim());
  const ranked: Array<{ item: T; rank: number; index: number }> = [];

  for (let index = 0; index < replies.length; index += 1) {
    const item = replies[index]!;
    if (needle === '') {
      ranked.push({ item, rank: 0, index });
      continue;
    }
    const title = foldForSearch(item.title);
    const keywords = item.keywords.map((k) => foldForSearch(k));
    const body = foldForSearch(item.body);

    let rank = -1;
    if (title === needle || keywords.some((k) => k === needle)) {
      rank = 0;
    } else if (title.startsWith(needle) || keywords.some((k) => k.startsWith(needle))) {
      rank = 1;
    } else if (title.includes(needle) || keywords.some((k) => k.includes(needle))) {
      rank = 2;
    } else if (body.includes(needle)) {
      rank = 3;
    }

    if (rank >= 0) {
      ranked.push({ item, rank, index });
    }
  }

  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.item.useCount !== b.item.useCount) return b.item.useCount - a.item.useCount;
    return a.index - b.index;
  });

  return ranked.slice(0, Math.max(0, limit)).map((entry) => entry.item);
}

/**
 * Replaces the active `[range.start, range.end]` `/query` token with the resolved reply text
 * without exceeding the channel's `maxLength`. Never auto-sends.
 */
export function insertSlashReplyToken(
  text: string,
  range: SlashReplyRange,
  resolvedBody: string,
  maxLength: number,
): InsertSlashReplyResult {
  const nextText = `${text.slice(0, range.start)}${resolvedBody}${text.slice(range.end)}`;
  if (nextText.length > maxLength) {
    return { fits: false, nextText: text, nextCursor: range.end };
  }
  return { fits: true, nextText, nextCursor: range.start + resolvedBody.length };
}

/** Guards Vietnamese/CJK IME composition events across browsers (including keyCode 229). */
export function isSlashImeEvent(
  event: { nativeEvent?: object | null; keyCode?: number | undefined },
  composing: boolean,
): boolean {
  const native = event.nativeEvent;
  const nativeComposing =
    native !== null &&
    native !== undefined &&
    'isComposing' in native &&
    (native as { isComposing?: unknown }).isComposing === true;
  return composing || nativeComposing || event.keyCode === 229;
}

/**
 * Safari can dispatch `compositionend` right before the Escape keydown that dismissed the IME candidate
 * window, with `isComposing` already false. Preserve the popover during that grace window.
 */
export function resolveSlashPopoverEscape({
  isComposing,
  keyCode,
  composing,
  nowMs,
  lastCompositionEndMs,
}: {
  isComposing: boolean;
  keyCode?: number;
  composing: boolean;
  nowMs: number;
  lastCompositionEndMs: number;
}): 'ignore_ime' | 'close' {
  if (composing || isComposing || keyCode === 229 || nowMs - lastCompositionEndMs < SLASH_IME_ESCAPE_GRACE_MS) {
    return 'ignore_ime';
  }
  return 'close';
}
