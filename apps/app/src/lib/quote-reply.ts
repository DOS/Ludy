// SPDX-License-Identifier: AGPL-3.0-only
// Where a quote link may be put into a reply (#2827). The link opens a private document (its address is the only secret), so it goes only into a conversation that is
// one customer's own: a direct message or an email thread. A comment thread's reply is public, so the link would be readable by everyone who sees the post. Every kind is
// named here, so a new kind of conversation has to be decided (the unit test lists them all).
import type { ConversationKind } from '@ludy/kernel-contract';

const ONE_TO_ONE: Readonly<Record<ConversationKind, boolean>> = { direct: true, email: true, comment_thread: false, lead: false };

export const canInsertQuoteLink = (kind: ConversationKind): boolean => ONE_TO_ONE[kind];

// The text of a reply box with a quote message added (#2827): the message goes after what the person wrote, a blank line between. The textarea's own maxLength stops typing but
// not text put in by code, and cutting the message would cut the link in it, so a message that does not fit is not added: `fits` is false and the text stays as it was, for
// the box to say so before the person sends (the server refuses a reply over the channel's limit, REPLY_TOO_LONG, but only at send time). The length is counted as the server
// counts it, on the trimmed text.
export function appendQuoteMessage(current: string, inserted: string, max: number): { text: string; fits: boolean } {
  const text = current.trim() === '' ? inserted : `${current.trimEnd()}\n\n${inserted}`;
  return text.trim().length <= max ? { text, fits: true } : { text: current, fits: false };
}
