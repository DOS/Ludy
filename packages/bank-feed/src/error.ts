// SPDX-License-Identifier: AGPL-3.0-only
// The error every bank feed adapter raises about a call or a page: a closed kind the sync records (#4244) and, for a page with a line that cannot be read, that line's position. A caller that only needs the reason
// catches this one class and never has to know which provider it talked to.

export type BankFeedErrorKind =
  // The provider refused the credential, or the credential may not read what the feed needs.
  | 'credentials'
  // This server's clock is out of the provider's window.
  | 'clock'
  // Too many calls: the job retries later.
  | 'rate_limited'
  // A page the adapter will not store: a line it cannot read. The cursor stays where it was.
  | 'bad_page'
  // The smallest window the adapter can ask for has more transactions than one pull may carry. The cursor stays where it was.
  | 'too_many_lines'
  // The provider answered something else, or not at all.
  | 'upstream'
  // The adapter was asked something it cannot do (a malformed credential, cursor or account, a host that is not the provider's).
  | 'config';

// The message is written by the adapter and carries at most an HTTP status or a provider's numeric code and the position of a bad item: never a credential, a response body or a transaction's text.
// `itemIndex` is that position (0-based, counted across the whole pull window; null when the error is not about one item).
export class BankFeedError extends Error {
  readonly kind: BankFeedErrorKind;
  readonly itemIndex: number | null;
  constructor(kind: BankFeedErrorKind, message: string, itemIndex: number | null = null) {
    super(message);
    this.name = 'BankFeedError';
    this.kind = kind;
    this.itemIndex = itemIndex;
  }
}
