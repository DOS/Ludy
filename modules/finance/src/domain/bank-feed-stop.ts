// SPDX-License-Identifier: AGPL-3.0-only
// When a bank feed has stopped in a way that needs a person (#6549, slice 1b of the "a connection needs you" notice of #2524). How the last pull ended is a closed kind kept on the
// mapped account (`last_pull_outcome`, `last_pull_outcome_at`, #4244). Nothing new is stored: the answer is a pure function of how the last pull ended and how the one now recorded ends.
// - A refused credential, a refused clock, a connection that cannot be read, a page that cannot be read and a day with more lines than one pull carries do not heal by waiting: told at once,
//   on the turn from fine to bad (none yet, a good pull, or a rate limit or upstream failure before it); a repeat of the same state, or another such kind after it, tells nobody again.
// - A rate limit and an upstream answer that was not understood usually heal, and the feed pulls once a day, so one failure is a blip and tells nobody. They are told when the pull before
//   failed the same way (no good pull in between, a good one would have recorded `ok`) at least STOP_AFTER_HOURS earlier: the trouble has lasted that long. Pulls that come more often than
//   that (a bank's hook notice, "sync now") would never show such a gap, so a feed with no good pull for STOP_AFTER_DAYS days is told too. The later pulls of the same trouble emit again;
//   the notice is written once per trouble and kind of trouble (finance's dispatch keys it by the last good pull and by `bankFeedStopClass`).
export const STOP_AFTER_HOURS = 6;
const STOP_AFTER_MS = STOP_AFTER_HOURS * 60 * 60 * 1000;
export const STOP_AFTER_DAYS = 2;
const STOP_AFTER_DAYS_MS = STOP_AFTER_DAYS * 24 * 60 * 60 * 1000;

// The kinds a person must act on, and the kinds that are told only when they last. `ok` and a missing outcome are neither.
export const BANK_FEED_STOP_AT_ONCE: ReadonlySet<string> = new Set(['credentials', 'clock', 'config', 'bad_page', 'too_many_lines']);
export const BANK_FEED_STOP_AFTER_A_WHILE: ReadonlySet<string> = new Set(['rate_limited', 'upstream']);

export interface BankFeedPullState {
  // The closed kind the last pull ended in, or null before any pull.
  outcome: string | null;
  // When that outcome was recorded.
  outcomeAt: Date | null;
}

// What the person is told to do: act (the connection has to be fixed or connected again) or wait (the bank's side usually heals). A notice is written once per trouble and class.
export function bankFeedStopClass(kind: string): 'act' | 'wait' {
  return BANK_FEED_STOP_AFTER_A_WHILE.has(kind) ? 'wait' : 'act';
}

// Does the pull now recorded (`after`) call for telling the owners, given how the one before it (`before`) ended and when the last good pull (or the mapping, when none yet) was?
export function bankFeedTurnedBad(before: BankFeedPullState, after: BankFeedPullState, lastGoodPull: Date): boolean {
  if (after.outcome === null || after.outcomeAt === null) return false;
  if (BANK_FEED_STOP_AT_ONCE.has(after.outcome)) return before.outcome === null || !BANK_FEED_STOP_AT_ONCE.has(before.outcome);
  if (!BANK_FEED_STOP_AFTER_A_WHILE.has(after.outcome)) return false;
  if (before.outcome === null || before.outcomeAt === null || !BANK_FEED_STOP_AFTER_A_WHILE.has(before.outcome)) return false;
  return after.outcomeAt.getTime() - before.outcomeAt.getTime() >= STOP_AFTER_MS || after.outcomeAt.getTime() - lastGoodPull.getTime() >= STOP_AFTER_DAYS_MS;
}
