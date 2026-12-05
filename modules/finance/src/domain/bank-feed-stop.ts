// SPDX-License-Identifier: AGPL-3.0-only
// When a bank feed has stopped in a way that needs a person (#6549, slice 1b of the "a connection needs you" notice of #2524). How the last pull ended is a closed kind kept on the
// mapped account (`last_pull_outcome`, `last_pull_outcome_at`, #4244), and the last good pull is `last_synced_at`. Nothing new is stored: the answer is a pure function of those.
// - A refused credential, a refused clock, a connection that cannot be read, a page that cannot be read and a day with more lines than one pull carries do not heal by waiting: told at once.
// - A rate limit and an upstream answer that was not understood usually heal: told only once they have lasted STOP_AFTER_HOURS since the last good pull (or since the account was mapped, when
//   it never had one), so a blip of the bank's side tells nobody.
export const STOP_AFTER_HOURS = 6;
const STOP_AFTER_MS = STOP_AFTER_HOURS * 60 * 60 * 1000;

// The kinds a person must act on, and the kinds that are told only after a while. `ok` and a missing outcome are neither.
export const BANK_FEED_STOP_AT_ONCE: ReadonlySet<string> = new Set(['credentials', 'clock', 'config', 'bad_page', 'too_many_lines']);
export const BANK_FEED_STOP_AFTER_A_WHILE: ReadonlySet<string> = new Set(['rate_limited', 'upstream']);

export interface BankFeedPullState {
  // The closed kind the last pull ended in, or null before any pull.
  outcome: string | null;
  // When that outcome was recorded.
  outcomeAt: Date | null;
}

// Does this state need a person? `basis` is the last good pull, or the day the account was mapped when it never pulled.
export function bankFeedNeedsAttention(state: BankFeedPullState, basis: Date): boolean {
  const { outcome, outcomeAt } = state;
  if (outcome === null || outcomeAt === null) return false;
  if (BANK_FEED_STOP_AT_ONCE.has(outcome)) return true;
  if (BANK_FEED_STOP_AFTER_A_WHILE.has(outcome)) return outcomeAt.getTime() - basis.getTime() >= STOP_AFTER_MS;
  return false;
}

// The feed turned bad with this record: it did not need a person before and does now. A repeat of the same bad state is not a turn (nothing is told twice), and a good pull in between
// (which moves `basis` to its own time) makes the next failure a new one.
export function bankFeedTurnedBad(before: BankFeedPullState, after: BankFeedPullState, basis: Date): boolean {
  return !bankFeedNeedsAttention(before, basis) && bankFeedNeedsAttention(after, basis);
}
